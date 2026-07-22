"""
ddddocr 本地点选验证码识别 HTTP 服务（高准确率版）

=== 与 ddddocr_server.py 的唯一差异 ===
仅修改 _scan_fonts() 以支持 Windows 字体路径。
其他逻辑（检测/OCR 集成/HOG/全排列/距离约束/HTTP 接口）完全保留。

字体扫描策略：
  - Windows: C:\\Windows\\Fonts\\*.{ttf,ttc,otf}，按关键字白名单 + 宽度法验证
  - macOS:   保留原 /System/Library/Fonts/** 逻辑
  - Linux:   /usr/share/fonts, ~/.fonts（思源/Noto）
  - 自定义:  环境变量 CAPTCHA_FONT_DIR 指向额外目录

接口:
  POST /click
  Body: {"image": "<base64>", "remark": "大中小"}
  Response: {"success": true, "data": {"result": "x1,y1|x2,y2|x3,y3"}}
"""

import base64
import io
import logging
import os
import platform
import sys
import time
from collections import Counter
from itertools import permutations

import cv2
import numpy as np
from flask import Flask, request, jsonify
from PIL import Image, ImageDraw, ImageFont

import ddddocr

app = Flask(__name__)
logging.basicConfig(level=logging.INFO, format='[%(asctime)s] %(message)s')
log = logging.getLogger('ddddocr-server')

# ── 模型 ──────────────────────────────────────────────────────────
# CAPTCHA_OCR_BETA=1 启用 ddddocr beta OCR 模型（准确率更高、单次稍慢），默认关闭
_USE_BETA_OCR = os.environ.get('CAPTCHA_OCR_BETA', '').strip() in ('1', 'true', 'True')
log.info('正在加载 ddddocr 模型...' + (' (OCR beta)' if _USE_BETA_OCR else ''))
_det = ddddocr.DdddOcr(det=True, ocr=False, show_ad=False)
_ocr = ddddocr.DdddOcr(det=False, ocr=True, beta=_USE_BETA_OCR, show_ad=False)
log.info('模型加载完成')

# ── 字体 ──────────────────────────────────────────────────────────
# 跨平台中文字体关键字白名单（小写匹配文件名）
# macOS 原生中文、苹方、思源、Noto、微软雅黑/宋体/黑体/楷体/仿宋/等线
_CHINESE_FONT_PATTERNS = [
    # macOS
    'PingFang', 'STHeiti', 'Songti', 'Hiragino Sans GB',
    'Kaiti', 'Baoli', 'Hanzipen', 'Lantinghei', 'Libian',
    'Weibei', 'Wawati', 'Xingkai', 'Yuanti', 'Yuppy',
    'Heiti', 'Fangsong', 'Arial Unicode',
    # Windows
    'msyh', 'msyhbd', 'simsun', 'simhei', 'simkai', 'simfang',
    'simyou', 'simli', 'deng', 'dengxian', 'fzhei', 'fzshu',
    'fzjk', 'fzxbs', 'fzxh', 'fzfs', 'fzshuxs',
    # Linux 思源/Noto
    'noto', 'sourcehan', 'wqy', 'arphic', 'cjk',
    # 等线（DengXian 同族）
    'dengxian',
]

_all_font_paths = []


def _list_font_files(roots):
    """在 roots 列表下递归找 .ttf / .ttc / .otf"""
    import glob
    out = []
    for root in roots:
        if not root or not os.path.isdir(root):
            continue
        for ext in ('ttf', 'ttc', 'otf'):
            # 加 NUL 规范化以兼容 Windows 长路径/奇怪字符
            pattern_t = os.path.join(root, '**', f'*.{ext}')
            try:
                out.extend(glob.glob(pattern_t, recursive=True))
            except Exception:
                pass
    # 去重并按文件名排序,稳定可复现
    return sorted(set(out))


def _filter_chinese(paths):
    """按关键字白名单过滤, 排除明显非中文（如 Arial、Times）"""
    keep = []
    for p in paths:
        base = os.path.basename(p).lower()
        if any(pat.lower() in base for pat in _CHINESE_FONT_PATTERNS):
            keep.append(p)
    return keep


def _scan_fonts():
    """启动时扫描系统内符合白名单的中文字体, 并验证确实能渲染中文(而非 fallback)"""
    sysname = platform.system()

    if sysname == 'Windows':
        # 1) Windows 系统字体目录
        roots = [r'C:\Windows\Fonts']
        # 2) 用户自定义(可放项目级字体)
        custom = os.environ.get('CAPTCHA_FONT_DIR', '').strip()
        if custom:
            roots.append(custom)
        all_paths = _list_font_files(roots)
    elif sysname == 'Darwin':
        all_paths = _list_font_files(['/System/Library/Fonts', '/Library/Fonts'])
    else:
        # Linux / WSL / 其他
        roots = [
            '/usr/share/fonts',
            '/usr/local/share/fonts',
            os.path.expanduser('~/.fonts'),
            os.path.expanduser('~/.local/share/fonts'),
        ]
        custom = os.environ.get('CAPTCHA_FONT_DIR', '').strip()
        if custom:
            roots.append(custom)
        all_paths = _list_font_files(roots)

    candidates = _filter_chinese(all_paths)
    log.info(f'[{sysname}] 找到 {len(candidates)} 个候选中文字体文件')

    # 2. 对每个文件尝试所有 index, 用"拉丁字 vs 中文字"宽度对比排除 fallback
    seen = set()
    for path in candidates:
        if path in seen:
            continue
        for idx in range(8):
            try:
                font = ImageFont.truetype(path, 40, index=idx)
            except Exception:
                break
            # 画一个中文字和一个拉丁字, 如果中文字宽度明显大于拉丁字,
            # 说明该字体具备原生中文字形(fallback 到 .notdef 时两者宽度接近)。
            # 用 font.getbbox 拿逻辑宽度, 不要依赖像素 getbbox(白底非零会返回整画布)
            try:
                cn_bb = font.getbbox('测')
                en_bb = font.getbbox('A')
                cn_w = cn_bb[2] - cn_bb[0]
                en_w = en_bb[2] - en_bb[0]
            except Exception:
                continue
            if cn_w >= 25 and cn_w >= en_w * 1.3:
                _all_font_paths.append((path, idx))
                seen.add(path)
                break

    log.info(f'扫描到 {len(_all_font_paths)} 个中文字体(已验证可渲染中文)')


_scan_fonts()

FEAT_SIZE = 32
_font_obj_cache = {}
_variant_cache = {}

# 全局 HOG: 32×32 → 324 维
_HOG_GLOBAL = cv2.HOGDescriptor(
    _winSize=(FEAT_SIZE, FEAT_SIZE),
    _blockSize=(16, 16),
    _blockStride=(8, 8),
    _cellSize=(8, 8),
    _nbins=9,
)

# 象限 HOG: 16×16 → 144 维(每个象限)
# 空间金字塔: 同一字不同半边(如 猜/携 的右半部 青/隽)在象限层面差异大
_HALF = FEAT_SIZE // 2
_HOG_QUAD = cv2.HOGDescriptor(
    _winSize=(_HALF, _HALF),
    _blockSize=(8, 8),
    _blockStride=(8, 8),
    _cellSize=(4, 4),
    _nbins=9,
)


def _to_hog(arr_norm):
    """全局 HOG + 四象限 HOG 拼接 → 324+4×144=900 维"""
    img2d = (arr_norm.reshape(FEAT_SIZE, FEAT_SIZE) * 255).astype(np.uint8)
    feat = _HOG_GLOBAL.compute(img2d).flatten()
    for y1, y2, x1, x2 in [
        (0, _HALF, 0, _HALF),
        (0, _HALF, _HALF, FEAT_SIZE),
        (_HALF, FEAT_SIZE, 0, _HALF),
        (_HALF, FEAT_SIZE, _HALF, FEAT_SIZE),
    ]:
        feat = np.concatenate([feat, _HOG_QUAD.compute(img2d[y1:y2, x1:x2]).flatten()])
    return feat


def _get_font(path, idx, size):
    key = (path, idx, size)
    if key not in _font_obj_cache:
        try:
            _font_obj_cache[key] = ImageFont.truetype(path, size, index=idx)
        except Exception:
            return None
    return _font_obj_cache[key]


def _render_variants(char):
    """
    渲染单个汉字的所有变体（多字体 × 多尺寸 × 多角度）。
    结果全局缓存：存 (K, D) 矩阵及其逐行 L2 范数（去均值后），
    供 _best_variant_sim 做一次性矩阵乘向量化的余弦相似度。
    """
    if char in _variant_cache:
        return _variant_cache[char]

    feats = []
    for size in [30, 36, 42]:
        for path, idx in _all_font_paths:
            font = _get_font(path, idx, size)
            if not font:
                continue
            for angle in [-25, -15, 0, 15, 25]:
                canvas = size + 30
                # 黑底白字渲染,getbbox 能正确返回字形边框
                img = Image.new('L', (canvas, canvas), 0)
                draw = ImageDraw.Draw(img)
                draw.text((15, 10), char, fill=255, font=font)
                bbox = img.getbbox()
                if bbox:
                    img = img.crop(bbox)
                if angle != 0:
                    img = img.rotate(angle, fillcolor=0, expand=False)
                img = img.resize((FEAT_SIZE, FEAT_SIZE), Image.LANCZOS)
                arr = np.array(img, dtype=np.float32) / 255.0  # 文字=1.0,背景=0.0
                feats.append(_to_hog(arr.flatten()))

    if not feats:
        matrix = np.zeros((0, _HOG_GLOBAL.compute(np.zeros((FEAT_SIZE, FEAT_SIZE), np.uint8)).flatten().shape[0]), dtype=np.float32)
        normed = matrix
        norms = np.zeros((0,), dtype=np.float32)
    else:
        matrix = np.stack(feats, axis=0).astype(np.float32)          # (K, D)
        # 预计算去均值 + L2 归一化，请求时只需一次矩阵乘
        centered = matrix - matrix.mean(axis=1, keepdims=True)
        norms = np.linalg.norm(centered, axis=1)                      # (K,)
        nz = norms > 1e-7
        normed = centered.copy()
        normed[nz] = centered[nz] / norms[nz, None]

    _variant_cache[char] = (matrix, normed, norms)
    log.info(f'渲染 "{char}": {matrix.shape[0]} 个变体')
    return _variant_cache[char]


# ── 预处理 ────────────────────────────────────────────────────────

def _crop_gray(img: Image.Image, box: list) -> np.ndarray:
    """裁剪检测区域 → 灰度 ndarray（解码只发生一次，供特征/OCR 复用）"""
    x1, y1, x2, y2 = box
    pad = 3
    x1, y1 = max(0, x1 - pad), max(0, y1 - pad)
    x2, y2 = min(img.width, x2 + pad), min(img.height, y2 + pad)
    cropped = img.crop((x1, y1, x2, y2))
    return np.array(cropped.convert('L'))


def _arr_to_bytes(arr):
    """ndarray → PNG bytes（给 ddddocr.classification 用，比 PIL save 快）"""
    ok, buf = cv2.imencode('.png', arr.astype(np.uint8))
    return buf.tobytes() if ok else b''


def _extract_feat(gray: np.ndarray):
    """从检测区域(灰度 ndarray)提取 HOG 特征向量(笔画方向直方图)"""
    # CLAHE 增强对比度
    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(4, 4))
    enhanced = clahe.apply(gray)
    # 自适应二值化
    binary = cv2.adaptiveThreshold(
        enhanced, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
        cv2.THRESH_BINARY, 11, 2
    )
    # 检测背景明暗:若多数像素是黑(说明二值化后前景=白底),不动;否则反色,确保前景=白
    if (binary == 0).sum() < (binary == 255).sum():
        binary = 255 - binary
    resized = cv2.resize(binary, (FEAT_SIZE, FEAT_SIZE), interpolation=cv2.INTER_LANCZOS4)
    arr = resized.astype(np.float32) / 255.0  # 前景=1.0,背景=0.0
    return _to_hog(arr.flatten())


# OCR 集成预处理管线。每项: (权重, 预处理函数 gray->gray)
# 原图最可信权重 1.0；其余各 0.5。
# 去掉了与 Otsu 高度冗余的「高斯模糊+Otsu」，减少无谓推理。
def _pre_otsu_inv(gray):
    _, binary = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    return binary


def _pre_clahe(gray):
    clahe = cv2.createCLAHE(clipLimit=3.0, tileGridSize=(4, 4))
    return clahe.apply(gray)


def _pre_inv(gray):
    return 255 - gray


_OCR_PIPE_FAST = [
    (1.0, lambda g: g),       # 原图
    (0.5, _pre_clahe),        # CLAHE 增强
    (0.5, _pre_otsu_inv),     # Otsu 二值化
]

# 低置信二次校验时补上的 2 路（含原来的高斯模糊+Otsu）
_OCR_PIPE_FULL_EXTRA = [
    (0.5, _pre_inv),                                   # 反色
    (0.5, lambda g: _pre_otsu_inv(cv2.GaussianBlur(g, (3, 3), 0))),  # 高斯模糊+Otsu
]


def _vote_weighted(weighted_results):
    """加权多数票：(char, weight) 列表 → (best_char, total_weight)。"""
    scores = {}
    for ch, w in weighted_results:
        scores[ch] = scores.get(ch, 0.0) + w
    best_char = max(scores, key=scores.get)
    return best_char, scores[best_char]


def _ocr_ensemble(gray, full=False):
    """
    同一区域用多种预处理分别 OCR（加权投票）。
    返回 (最佳字符, 置信度[0~1], 所有结果集合, (char,weight) 列表)。
    full=True 时补齐 5 路，用于低置信二次校验。
    """
    pipe = _OCR_PIPE_FAST + (_OCR_PIPE_FULL_EXTRA if full else [])
    weighted = []
    for w, pre in pipe:
        try:
            ch = _ocr.classification(_arr_to_bytes(pre(gray)))
        except Exception:
            continue
        if ch:
            weighted.append((ch, w))
    if not weighted:
        return '', 0.0, set(), []

    char, total_w = _vote_weighted(weighted)
    confidence = total_w / sum(w for _, w in weighted)
    return char, confidence, set(ch for ch, _ in weighted), weighted


# ── 相似度 ────────────────────────────────────────────────────────

def _cosine_sim(a, b):
    a = a - a.mean()
    b = b - b.mean()
    na, nb = np.linalg.norm(a), np.linalg.norm(b)
    if na < 1e-7 or nb < 1e-7:
        return 0.0
    return float(np.dot(a, b) / (na * nb))


def _best_variant_sim(variant_entry, feat):
    """
    向量化余弦相似度：variant_entry = (matrix, normed, norms)。
    feat 归一化后与 normed 做一次矩阵乘，取最大值。
    （已 benchmark：比逐变体 Python 循环快约 45×）
    """
    _, normed, _ = variant_entry
    if normed.shape[0] == 0:
        return -1.0
    f = feat - feat.mean()
    nf = np.linalg.norm(f)
    if nf < 1e-7:
        return -1.0
    sims = normed @ (f / nf)   # (K,) 内积 = 余弦（normed 已归一化）
    return float(sims.max())


def _dist(a, b):
    return ((a['x'] - b['x']) ** 2 + (a['y'] - b['y']) ** 2) ** 0.5


# ── 核心识别 ──────────────────────────────────────────────────────

# 评分融合权重（图像相似度为主，OCR 为辅）
_IMG_W = 0.7
_OCR_W = 0.3
# 最优/次优总分差距小于此阈值时触发低置信二次校验
_RECHECK_MARGIN = 0.05


def _compute_score_matrix(prompt, prompt_vars, detected):
    """
    综合评分矩阵：图像相似度(HOG 余弦, 已归一化 0~1) 与 OCR 命中(0/1) 加权融合。
    img_sim 原始范围约 -1~1，映射到 0~1 后与 ocr_match 同量纲，避免相互压制。
    """
    n, m = len(prompt), len(detected)
    # 收集本批图像相似度的全局 min/max，做线性归一化
    sims = [[0.0] * m for _ in range(n)]
    g_min, g_max = float('inf'), -float('inf')
    for pi in range(n):
        entry = prompt_vars[prompt[pi]]
        for di in range(m):
            s = _best_variant_sim(entry, detected[di]['feat'])
            sims[pi][di] = s
            if s < g_min:
                g_min = s
            if s > g_max:
                g_max = s
    span = (g_max - g_min) if (g_max - g_min) > 1e-6 else 1.0

    score = [[0.0] * m for _ in range(n)]
    for pi in range(n):
        for di in range(m):
            img_norm = (sims[pi][di] - g_min) / span  # 0~1
            # OCR 命中：提示字 == 检测框最佳字 → 1；提示字出现在候选集 → 0.5
            ocr_match = 0.0
            if detected[di]['char'] == prompt[pi]:
                ocr_match = 1.0
            elif prompt[pi] in detected[di]['all_ocr']:
                ocr_match = 0.5
            score[pi][di] = _IMG_W * img_norm + _OCR_W * ocr_match
    return score


def solve_click_captcha(img_bytes: bytes, prompt: str) -> list[dict]:
    # ── 1. 检测 ──
    boxes = _det.detection(img_bytes)
    if not boxes:
        raise ValueError('未检测到任何目标')

    img = Image.open(io.BytesIO(img_bytes))
    min_dist = min(img.width, img.height) * 0.10

    # ── 2. 裁剪(灰度 ndarray) + OCR 集成 + 特征提取 ──
    # 裁剪图只解码一次，OCR/特征复用同一 ndarray，避免重复 PNG 解码。
    detected = []
    for box in boxes:
        gray = _crop_gray(img, box)
        char, confidence, all_results, weighted = _ocr_ensemble(gray, full=False)
        cx = (box[0] + box[2]) / 2
        cy = (box[1] + box[3]) / 2
        feat = _extract_feat(gray)
        detected.append({
            'char': char,
            'confidence': confidence,
            'all_ocr': all_results,
            'weighted': weighted,   # 低置信二次校验复用
            'gray': gray,
            'x': cx, 'y': cy,
            'feat': feat,
        })

    ocr_summary = [f'{d["char"]}({d["confidence"]:.0%})' for d in detected]
    log.info(f'检测到 {len(detected)} 个目标: {ocr_summary}')
    log.info(f'提示字符: {list(prompt)}, 最小距离: {min_dist:.0f}px')

    # ── 3. 渲染提示字变体（全局缓存，含预归一化矩阵） ──
    prompt_vars = {}
    for ch in set(prompt):
        prompt_vars[ch] = _render_variants(ch)

    # ── 4. 综合评分矩阵（归一化融合） ──
    score = _compute_score_matrix(prompt, prompt_vars, detected)

    for pi in range(len(prompt)):
        row = ', '.join(f'{score[pi][di]:.2f}' for di in range(len(detected)))
        log.info(f'评分[{prompt[pi]}]: [{row}]')

    # ── 5. 全排列搜索（找总分最高的合法分配） ──
    n, m = len(prompt), len(detected)

    def search(relaxed):
        best_total, second_total = -float('inf'), -float('inf')
        best_perm = None
        for perm in permutations(range(m), n):
            if not relaxed:
                ok = True
                for i in range(n):
                    for j in range(i + 1, n):
                        if _dist(detected[perm[i]], detected[perm[j]]) < min_dist:
                            ok = False
                            break
                    if not ok:
                        break
                if not ok:
                    continue
            total = sum(score[i][perm[i]] for i in range(n))
            if total > best_total:
                second_total = best_total
                best_total = total
                best_perm = perm
            elif total > second_total:
                second_total = total
        return best_perm, best_total, second_total

    best_perm, best_total, second_total = search(relaxed=False)

    # 无合法分配时放宽距离约束
    if best_perm is None:
        log.warning('无可行分配，放宽距离约束')
        best_perm, best_total, second_total = search(relaxed=True)

    # ── 6. 低置信二次校验：最优与次优差距过小，对涉及框用完整 5 路 OCR 重算 ──
    if best_perm is not None and (best_total - second_total) < _RECHECK_MARGIN:
        recheck_boxes = set(best_perm)
        low_conf = any(detected[di]['confidence'] < 0.6 for di in recheck_boxes)
        if low_conf:
            log.info(f'低置信({best_total - second_total:.3f}<{_RECHECK_MARGIN})，二次校验(完整5路OCR)')
            changed = False
            for di in recheck_boxes:
                if detected[di]['confidence'] < 0.6:
                    ch, conf, allr, w = _ocr_ensemble(detected[di]['gray'], full=True)
                    if ch and ch != detected[di]['char']:
                        detected[di]['char'] = ch
                        detected[di]['confidence'] = conf
                        detected[di]['all_ocr'] = allr
                        detected[di]['weighted'] = w
                        changed = True
            if changed:
                score = _compute_score_matrix(prompt, prompt_vars, detected)
                for pi in range(n):
                    row = ', '.join(f'{score[pi][di]:.2f}' for di in range(len(detected)))
                    log.info(f'重评[{prompt[pi]}]: [{row}]')
                best_perm, best_total, _ = search(relaxed=False)
                if best_perm is None:
                    best_perm, best_total, _ = search(relaxed=True)

    # ── 7. 组装结果 ──
    result = []
    if best_perm is None:
        return result
    for i in range(n):
        di = best_perm[i]
        d = detected[di]
        result.append({'x': round(d['x'], 1), 'y': round(d['y'], 1)})
        log.info(
            f'  "{prompt[i]}" → 检测[{di}] '
            f'(OCR="{d["char"]}" {d["confidence"]:.0%}, '
            f'score={score[i][di]:.3f})'
        )

    return result


# ── HTTP ──────────────────────────────────────────────────────────

@app.route('/click', methods=['POST'])
def click():
    t0 = time.time()
    try:
        data = request.get_json(force=True)
        image_b64 = data.get('image', '')
        prompt = data.get('remark', '')

        if not image_b64 or not prompt:
            return jsonify({'success': False, 'message': '缺少参数'}), 400

        img_bytes = base64.b64decode(image_b64)
        points = solve_click_captcha(img_bytes, prompt)
        result_str = '|'.join(f'{p["x"]},{p["y"]}' for p in points)

        elapsed = (time.time() - t0) * 1000
        log.info(f'完成: prompt="{prompt}" result="{result_str}" 耗时={elapsed:.0f}ms')

        return jsonify({
            'success': True,
            'data': {'result': result_str, 'id': ''}
        })
    except Exception as e:
        elapsed = (time.time() - t0) * 1000
        log.error(f'失败 ({elapsed:.0f}ms): {e}')
        return jsonify({'success': False, 'message': str(e)}), 500


@app.route('/health', methods=['GET'])
def health():
    return jsonify({'status': 'ok', 'engine': 'ddddocr', 'fonts': len(_all_font_paths)})


# ── 服务器时间同步（避开浏览器跨域：由 Python 端代理请求时间源） ──
import urllib.request
import urllib.error

# 国家授时中心毫秒级北京时间接口（time.syiban.com）
# 响应体: "Newtime" + base64("YYYY-MM-DD HH:MM:SS.fff")，时间为北京时间(UTC+8)
_TIME_API = 'http://time.syiban.com/get_bjtime_syhaomiao.php'


def _fetch_bjtime_once(timeout=3.0):
    """请求一次时间源 → (server_ts_ms, rtt_ms)。失败抛异常。"""
    t0 = time.time()
    url = f'{_TIME_API}?q={int(t0 * 1000)}'
    req = urllib.request.Request(url, headers={
        'User-Agent': 'Mozilla/5.0',
        'Referer': 'http://time.syiban.com/haomiao.php',
    })
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode('utf-8', errors='ignore').strip()
    t1 = time.time()
    rtt_ms = (t1 - t0) * 1000
    # "Newtime" + base64(北京时间字符串)
    body = raw[len('Newtime'):] if raw.startswith('Newtime') else raw
    import base64 as _b64
    decoded = _b64.b64decode(body).decode('utf-8').strip()  # "2026-07-23 00:02:43.438"
    # 北京时间(UTC+8) → UTC 毫秒
    from datetime import datetime, timezone, timedelta
    dt = datetime.strptime(decoded, '%Y-%m-%d %H:%M:%S.%f')
    dt_utc = dt.replace(tzinfo=timezone(timedelta(hours=8))).astimezone(timezone.utc)
    server_ts = int(dt_utc.timestamp() * 1000)
    return server_ts, rtt_ms


def _sync_server_time(samples=5):
    """多次采样，剔除 RTT 异常，取偏移中位数。返回 (server_ts_ms, rtt_ms, offsets)。"""
    import time as _t
    offsets = []
    best_rtt = None
    for i in range(samples):
        try:
            server_ts, rtt_ms = _fetch_bjtime_once()
            local_mid = _t.time() * 1000 - rtt_ms / 2  # 请求中点本地时刻
            offsets.append(server_ts - local_mid)
            if best_rtt is None or rtt_ms < best_rtt:
                best_rtt = rtt_ms
        except Exception as e:
            log.warning(f'时间采样失败({i+1}): {e}')
        if i < samples - 1:
            _t.sleep(0.15)
    if not offsets:
        return None, None, []
    offsets.sort()
    median_off = offsets[len(offsets) // 2]
    # 当前服务器时刻 = 本地时刻 + 中位偏移
    server_now = _t.time() * 1000 + median_off
    return int(server_now), int(best_rtt) if best_rtt else 0, offsets


@app.route('/time', methods=['GET'])
def get_time():
    """返回校准后的服务器毫秒时间戳。JS 端仅调本地此接口，避免跨域。"""
    t0 = time.time()
    try:
        samples = int(request.args.get('samples', 5))
        samples = max(1, min(samples, 10))
        server_ts, rtt_ms, offsets = _sync_server_time(samples)
        if server_ts is None:
            return jsonify({'success': False, 'message': '所有时间源采样失败'}), 502
        spread = (max(offsets) - min(offsets)) if offsets else 0
        elapsed = (time.time() - t0) * 1000
        log.info(f'时间同步: ts={server_ts} rtt={rtt_ms}ms spread={spread:.0f}ms n={len(offsets)} 耗时={elapsed:.0f}ms')
        return jsonify({
            'success': True,
            'server_time': server_ts,        # 校准后的服务器毫秒时间戳
            'rtt': rtt_ms,                    # 最佳样本往返延迟(ms)
            'spread': round(spread),          # 样本离散度(ms)，越小越可信
            'samples': len(offsets),
            'source': 'syiban_bjtime',
        })
    except Exception as e:
        log.error(f'/time 失败: {e}')
        return jsonify({'success': False, 'message': str(e)}), 500


if __name__ == '__main__':
    import argparse

    parser = argparse.ArgumentParser(description='ddddocr 点选验证码识别服务')
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=9898)
    parser.add_argument('--debug', action='store_true')
    args = parser.parse_args()

    log.info(f'启动: http://{args.host}:{args.port} ({len(_all_font_paths)} 个中文字体)')
    app.run(host=args.host, port=args.port, debug=args.debug)
