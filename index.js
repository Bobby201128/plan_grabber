// ==UserScript==
// @name         GLM验证码自动识别
// @namespace    05info
// @author       Spanky
// @version      1.3.0
// @description  纯验证码识别助手 - 配合本地 Python OCR 服务自动识别并点击腾讯点选验证码（支持旧版/新版-dy）
// @match        https://*.bigmodel.cn/*
// @match        https://*.gtimg.com/*
// @match        https://*.captcha.qcloud.com/*
// @require      https://cdn.jsdelivr.net/npm/jquery@3.7.1/dist/jquery.min.js
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @connect      turing.captcha.qcloud.com
// @connect      127.0.0.1:9898
// @connect      127.0.0.1
// @connect      *
// @grant        unsafeWindow
// @grant        GM_setValue
// @grant        GM_getValue
// ==/UserScript==

(function (win) {
    'use strict';

    // ==================== 验证码自动解题 ====================
    // 不区分 iframe/主页：智谱页面的验证码是内联渲染到主页面的，
    // 解题器按元素存在性自检（findBgEl），有验证码才识别。
    function initCaptchaSolver() {
        var CLICK_OCR_URL = 'http://127.0.0.1:9898/click';

        function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
        // 解题器日志：控制台 + 回显到悬浮窗日志区（外层 updateLog 在主页面作用域）
        function log(msg) {
            console.log('%c[CaptchaSolver] ' + msg, 'color:#58a6ff');
            try { updateLog('[识别] ' + msg); } catch (e) {}
        }

        // ==================== 双格式选择器（旧版 #slideBg / 新版 -dy 点选） ====================
        // 旧版：#slideBg / #instructionText / .tc-success / #tcaptcha_note / #reload / .verify-btn
        // 新版：.tencent-captcha-dy__verify-bg-img 等 BEM 类名，id 不固定
        // pick(selectors)：按数组顺序返回第一个命中的元素
        function pick(selectors) {
            for (var i = 0; i < selectors.length; i++) {
                var el = document.querySelector(selectors[i]);
                if (el) return el;
            }
            return null;
        }

        // 取元素背景图 url（inline style 与 computed style 都查）
        function getBgUrl(el) {
            if (!el) return '';
            // 1. inline style（用户给的 -dy 元素即此情况）
            var s = el.style && el.style.backgroundImage;
            if (s && s !== 'none' && s.indexOf('url') >= 0) return s;
            // 2. computed style（样式表里设的）
            try {
                var cs = getComputedStyle(el).backgroundImage;
                if (cs && cs !== 'none' && cs.indexOf('url') >= 0) return cs;
            } catch (e) {}
            return '';
        }

        function parseBgUrl(bgStr) {
            var m = bgStr.match(/url\(["']?([^"')]+)/);
            return m ? m[1] : '';
        }

        // 背景图元素（点选区域）：扫描所有候选，返回第一个真正带 url(...) 背景的。
        // 不能只取第一个命中的选择器——页面可能存在隐藏的旧版 #slideBg 空元素，
        // 把真正的新版 -dy 背景元素遮蔽掉。
        function findBgEl() {
            var candidates = document.querySelectorAll(
                '#slideBg, .tencent-captcha-dy__verify-bg-img, [class*="verify-bg-img"], [class*="verify-img"]'
            );
            for (var i = 0; i < candidates.length; i++) {
                if (parseBgUrl(getBgUrl(candidates[i]))) return candidates[i];
            }
            return null;
        }

        // 提示文字元素："请依次点击 大 中 小"
        // 同 findBgEl：扫描所有候选，返回第一个真正有「请依次点击」文本的，避免空元素遮蔽。
        // 选择器基于真实 DOM：新版 -dy 的提示在 .tencent-captcha-dy__header-text。
        function findInstrEl() {
            var candidates = document.querySelectorAll(
                '#instructionText, .tencent-captcha-dy__header-text, ' +
                '.tencent-captcha-dy__verify-text, [class*="instruction"], ' +
                '[class*="verify-title"], [class*="header-text"]'
            );
            for (var i = 0; i < candidates.length; i++) {
                var t = (candidates[i].textContent || '').trim();
                // 必须含「请依次点击」，严格匹配点选提示，排除其他中文文案
                if (t && t.indexOf('请依次点击') >= 0) return candidates[i];
            }
            return null;
        }

        // 元素是否真正可见：综合 inline style + computed style + 父链 display
        function isVisible(el) {
            if (!el) return false;
            for (var node = el; node && node !== document; node = node.parentElement) {
                var inline = node.style && node.style.display;
                if (inline === 'none') return false;
                try {
                    if (getComputedStyle(node).display === 'none') return false;
                } catch (e) {}
            }
            return true;
        }

        // 状态遮罩容器（成功/错误都在它内部，初始 display:none）
        function findStatusArea() {
            return pick(['.tencent-captcha-dy__verify-status-area',
                         '[class*="verify-status-area"]']);
        }

        function isSolved() {
            // 旧版：.tc-success 可见即通过
            var oldEl = document.querySelector('.tc-success');
            if (oldEl && isVisible(oldEl)) return true;
            // 新版：状态遮罩可见 且 内含成功图标
            var area = findStatusArea();
            if (!area || !isVisible(area)) return false;
            return !!(area.querySelector('.tencent-captcha-dy__verify-status-img--success, [class*="verify-status-img--success"]'));
        }

        function hasError() {
            // 旧版：#tcaptcha_note 可见即错误
            var oldNote = document.querySelector('#tcaptcha_note, .tcaptcha_note');
            if (oldNote && isVisible(oldNote)) return true;
            // 新版：状态遮罩可见 且 内含错误提示文本
            // 注意：error-tip 元素始终在 DOM 里（文本"验证错误,请重试"），不能直接判断它，
            // 必须以其父容器 verify-status-area 是否可见为前提。
            var area = findStatusArea();
            if (!area || !isVisible(area)) return false;
            var errEl = area.querySelector('.tencent-captcha-dy__verify-error-tip, .tencent-captcha-dy__verify-error-text, [class*="verify-error"]');
            return !!errEl;
        }

        function findReloadBtn() {
            // 旧版 #reload；新版 .footer-icon--refresh（真实 DOM）
            return pick(['#reload', '.tc-action-reload',
                         '.tencent-captcha-dy__footer-icon--refresh',
                         '[class*="footer-icon--refresh"]', '[class*="reload"]']);
        }

        function findConfirmBtn() {
            // 旧版 .verify-btn；新版 .verify-confirm-btn（真实 DOM，文本「确定」）
            return pick(['.verify-btn', '#verify-btn',
                         '.tencent-captcha-dy__verify-confirm-btn',
                         '[class*="verify-confirm-btn"]']);
        }

        // 下载图片 → 直接返回纯 base64（去掉 blob→FileReader→dataURL→strip 的多轮转换）
        function fetchImageBase64(url) {
            return new Promise(function (resolve, reject) {
                if (typeof GM_xmlhttpRequest !== 'undefined') {
                    GM_xmlhttpRequest({
                        method: 'GET', url: url, responseType: 'arraybuffer',
                        onload: function (r) {
                            try {
                                var bytes = new Uint8Array(r.response);
                                var bin = '';
                                for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
                                resolve(btoa(bin));
                            } catch (e) { reject(e); }
                        },
                        onerror: function () { reject(new Error('下载图片失败')); }
                    });
                } else {
                    fetch(url).then(function (r) { return r.arrayBuffer(); })
                    .then(function (buf) {
                        try {
                            var bytes = new Uint8Array(buf);
                            var bin = '';
                            for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
                            resolve(btoa(bin));
                        } catch (e) { reject(e); }
                    }).catch(reject);
                }
            });
        }

        function callClickOcr(base64, text) {
            var body = JSON.stringify({ image: base64, remark: text });
            if (typeof GM_xmlhttpRequest !== 'undefined') {
                return new Promise(function (resolve, reject) {
                    GM_xmlhttpRequest({
                        method: 'POST', url: CLICK_OCR_URL,
                        headers: { 'Content-Type': 'application/json' },
                        data: body,
                        onload: function (r) {
                            try { resolve(JSON.parse(r.responseText)); }
                            catch (e) { reject(new Error('响应解析失败')); }
                        },
                        onerror: function () { reject(new Error('ddddocr 连接失败')); }
                    });
                });
            }
            return fetch(CLICK_OCR_URL, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body
            }).then(function (r) { return r.json(); });
        }

        async function ocrRecognize(base64, text) {
            try {
                var resp = await callClickOcr(base64, text);
                if (resp.success && resp.data && resp.data.result) {
                    return resp.data.result.split('|').map(function (p) {
                        var xy = p.split(',');
                        return { x: parseFloat(xy[0]), y: parseFloat(xy[1]) };
                    });
                }
            } catch (e) { log('ddddocr 失败: ' + e.message); }
            return [];
        }

        // 取自然尺寸：直接用 URL（浏览器会复用缓存，无需重新编码 dataURL）
        function getImageSize(url) {
            return new Promise(function (resolve) {
                var img = new Image();
                img.onload = function () { resolve({ w: img.naturalWidth, h: img.naturalHeight }); };
                img.onerror = function () { resolve(null); };
                img.src = url;
            });
        }

        function simulateClick(el, x, y, imgW, imgH) {
            var rect = el.getBoundingClientRect();
            var scaleX = imgW > 0 ? rect.width / imgW : 1;
            var scaleY = imgH > 0 ? rect.height / imgH : 1;
            // 落点中心精确对齐 OCR 坐标；仅保留极小随机抖动（±3px）模拟真人，
            // 不破坏识别准确度（旧版 ±20px 会把点击挪出小字符的命中范围）。
            var offsetX = (Math.random() - 0.5) * 6;
            var offsetY = (Math.random() - 0.5) * 6;
            var cx = rect.left + x * scaleX + offsetX;
            var cy = rect.top + y * scaleY + offsetY;
            var w = el.ownerDocument.defaultView || window;

            var base = { clientX: cx, clientY: cy, bubbles: true, cancelable: true, view: w };
            var pointer = Object.assign({}, base, {
                pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, pressure: 0.5
            });

            try { if (w.PointerEvent) el.dispatchEvent(new w.PointerEvent('pointerdown', pointer)); } catch (e) {}
            el.dispatchEvent(new w.MouseEvent('mousedown', base));
            try { if (w.PointerEvent) el.dispatchEvent(new w.PointerEvent('pointerup', pointer)); } catch (e) {}
            el.dispatchEvent(new w.MouseEvent('mouseup', base));
            el.dispatchEvent(new w.MouseEvent('click', base));
        }

        var solving = false;
        var lastBgUrl = '';

        // 微任务延迟：比 setTimeout 更快归一化到下一帧前
        function microTick() { return new Promise(function (r) { Promise.resolve().then(r); }); }
        function rafPromise() {
            return new Promise(function (r) {
                if (typeof requestAnimationFrame !== 'undefined') requestAnimationFrame(r);
                else setTimeout(r, 16);
            });
        }

        async function trySolveOnce() {
            var bgEl = findBgEl();
            if (!bgEl) return 'wait';

            var bgUrl = parseBgUrl(getBgUrl(bgEl));
            if (!bgUrl) return 'wait';

            if (isSolved()) return 'solved';

            if (hasError()) {
                log('错误提示，刷新');
                var rb = findReloadBtn();
                if (rb) rb.click();
                lastBgUrl = '';
                await sleep(300);   // 仅等刷新按钮响应，原 1500ms
                return 'retry';
            }

            if (bgUrl === lastBgUrl) return 'same';
            lastBgUrl = bgUrl;
            log('检测到验证码图片: ' + bgEl.className + ' → ' + bgUrl.substring(0, 80) + '...');

            var instrEl = findInstrEl();
            if (!instrEl) return 'wait';
            var rawText = instrEl.textContent || '';
            if (rawText.indexOf('错误') >= 0 || rawText.indexOf('重试') >= 0 || rawText.indexOf('失败') >= 0) {
                log('错误文本，刷新');
                var rb2 = findReloadBtn();
                if (rb2) rb2.click();
                lastBgUrl = '';
                await sleep(300);
                return 'retry';
            }
            var text = rawText.replace(/请依次点击[：:]\s*/, '').replace(/\s+/g, '').trim();
            log('目标字符: ' + text);

            // ★ 并行：下载图片(网络) + 取自然尺寸(浏览器缓存解码)。两者完全同时进行，
            //   原来是 fetchImage → getImageSize → ocr 三段串行，现改为 fetch || size，再 OCR。
            var imgBase64, imgSize;
            try {
                var results = await Promise.all([
                    fetchImageBase64(bgUrl),
                    getImageSize(bgUrl)
                ]);
                imgBase64 = results[0];
                imgSize = results[1];
            } catch (e) { log('图片下载失败: ' + e.message); return 'retry'; }

            // 必须有自然尺寸：OCR 返回的是自然图坐标，scaleX=rect.width/imgW 才能正确映射。
            // 拿不到尺寸时不能用 rect 兜底（会导致 2x 偏移），直接重试。
            if (!imgSize) { log('无法获取图片尺寸，重试'); return 'retry'; }
            var imgW = imgSize.w;
            var imgH = imgSize.h;

            var coords = await ocrRecognize(imgBase64, text);
            if (!coords || coords.length === 0) { log('OCR 无结果'); return 'retry'; }

            log('坐标: ' + coords.map(function (c) { return c.x + ',' + c.y; }).join(' | ') + ' (' + imgW + 'x' + imgH + ')');

            // ★ 点击：去掉 150ms 间隔，连续派发，仅用 raf 让每次落点分到不同帧（视觉可信 + 不阻塞）
            for (var i = 0; i < coords.length; i++) {
                simulateClick(bgEl, coords[i].x, coords[i].y, imgW, imgH);
                await rafPromise();   // ~16ms，原 150ms
            }

            // ★ 确认按钮：点完字后立即轮询（20ms 步进）等 --disabled 移除，原是 100ms 步进 + 300ms 前置 sleep
            var confirmBtn = findConfirmBtn();
            if (confirmBtn) {
                var waited = 0;
                while (confirmBtn.classList && confirmBtn.classList.contains('tencent-captcha-dy__verify-confirm-btn--disabled') && waited < 1500) {
                    await sleep(20);
                    waited += 20;
                }
                confirmBtn.click();
            }
            return 'clicked';
        }

        async function solveCurrentCaptcha() {
            if (solving) return;
            solving = true;
            // 失败自动重试：不限制总次数，直到验证通过 或 验证码消失。
            // 每次点击确定后未通过即主动刷新换图（服务端会换一张新图重新 OCR），
            // 避免在同一张难图上死磕，也避免 bgUrl===lastBgUrl 卡在 'same'。
            while (solving) {
                if (isSolved()) { log('验证通过!'); break; }
                // 验证码已消失（关闭/跳转）→ 退出
                var bgEl = findBgEl();
                if (!bgEl || !parseBgUrl(getBgUrl(bgEl))) { break; }

                var result = await trySolveOnce();
                if (result === 'solved') { log('验证通过!'); break; }
                if (result === 'same' || result === 'wait') { await sleep(120); continue; }
                if (result === 'clicked') {
                    await sleep(400);   // 等 status-area 翻转
                    if (isSolved()) { log('验证通过!'); break; }
                    // 点完确定但未通过（无论是否报错）→ 主动刷新换图重试
                    if (!hasError()) log('未通过，刷新换图重试');
                    else log('识别错误，刷新重试');
                    var refreshBtn = findReloadBtn();
                    if (refreshBtn) refreshBtn.click();
                    lastBgUrl = '';
                    await sleep(300);   // 等新图加载
                    continue;
                }
                // 'retry'：trySolveOnce 内部已刷新或下载失败，直接继续
                await sleep(120);
            }
            solving = false;
        }

        // 观察器去抖：用 microtask 立即响应（原 setTimeout 100ms）
        var tickScheduled = false;
        function scheduleCheck() {
            if (tickScheduled) return;
            tickScheduled = true;
            microTick().then(function () { tickScheduled = false; checkAndSolve(); });
        }

        function checkAndSolve() {
            if (solving || isSolved()) return;
            var bgEl = findBgEl();
            if (!bgEl) return;
            if (!parseBgUrl(getBgUrl(bgEl))) return;
            solveCurrentCaptcha();
        }

        log('验证码解题器已启动 (持续监听, GM=' + (typeof GM_xmlhttpRequest !== 'undefined') + ')');
        var observer = new MutationObserver(scheduleCheck);
        observer.observe(document.body || document.documentElement, {
            childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'src']
        });
        setTimeout(checkAndSolve, 200);
        // 高频兜底轮询：原 500ms → 150ms，确保任何漏检的 mutation 也能快速捕获
        setInterval(checkAndSolve, 150);
    }

    // ==================== 主页面：注入悬浮窗（仅状态展示，不做抢购） ====================
    var logLines = [];

    function log(tag, msg) {
        var time = new Date().toLocaleTimeString();
        var line = '[' + time + '][' + tag + '] ' + msg;
        console.log(line);
        updateLog(tag + ': ' + msg);
    }

    function updateLog(msg) {
        logLines.push(new Date().toLocaleTimeString() + ' ' + msg);
        if (logLines.length > 50) logLines.shift();
        var el = document.getElementById('cc-log-area');
        if (el) {
            el.textContent = logLines.join('\n');
            el.scrollTop = el.scrollHeight;
        }
    }

    function updatePanelState(text, statusClass) {
        var dot = document.getElementById('cc-status-dot');
        var textEl = document.getElementById('cc-status-text');
        if (textEl) textEl.textContent = text;
        if (dot) {
            dot.className = 'cc-status-dot';
            if (statusClass) dot.classList.add('cc-' + statusClass);
        }
    }

    function saveSetting(key, value) {
        try { GM_setValue(key, value); return; } catch (e) {}
        try { localStorage.setItem(key, value); } catch (e) {}
    }

    function loadSetting(key, def) {
        try { var v = GM_getValue(key); if (v !== undefined && v !== null) return v; } catch (e) {}
        try { var lv = localStorage.getItem(key); if (lv !== null) return lv; } catch (e) {}
        return def;
    }

    function clampPanelPos(left, top, elWidth, elHeight) {
        var vw = window.innerWidth;
        var vh = window.innerHeight;
        var minVisible = 40;
        var w = elWidth || 280;
        var h = elHeight || 100;
        var clampedLeft = Math.max(-(w - minVisible), Math.min(left, vw - minVisible));
        var clampedTop = Math.max(-(h - minVisible), Math.min(top, vh - minVisible));
        return { left: clampedLeft, top: clampedTop };
    }

    function makeDraggable(el) {
        var isDragging = false;
        var startX, startY, elStartX, elStartY;

        el.addEventListener('mousedown', function (e) {
            if (['BUTTON', 'INPUT', 'LABEL', 'TEXTAREA'].indexOf(e.target.tagName) >= 0) return;
            isDragging = true;
            el.classList.add('cc-dragging');
            startX = e.clientX;
            startY = e.clientY;
            var rect = el.getBoundingClientRect();
            elStartX = rect.left;
            elStartY = rect.top;
            e.preventDefault();
        });

        document.addEventListener('mousemove', function (e) {
            if (!isDragging) return;
            el.style.left = (elStartX + e.clientX - startX) + 'px';
            el.style.top = (elStartY + e.clientY - startY) + 'px';
            el.style.right = 'auto';
        });

        document.addEventListener('mouseup', function () {
            if (isDragging) {
                isDragging = false;
                el.classList.remove('cc-dragging');
                var rect = el.getBoundingClientRect();
                var clamped = clampPanelPos(rect.left, rect.top, rect.width, rect.height);
                el.style.left = clamped.left + 'px';
                el.style.top = clamped.top + 'px';
                saveSetting('cc_panel_pos', JSON.stringify(clamped));
            }
        });
    }

    function injectStyles() {
        var css = '' +
            '#cc-control-panel {' +
            '  position: fixed; top: 50px; right: 10px; z-index: 2000000022;' +
            '  background: rgba(0,0,0,0.88); color: #fff;' +
            '  padding: 10px 14px; border-radius: 8px;' +
            '  font: 13px/1.6 "SF Mono", Consolas, monospace;' +
            '  user-select: none; cursor: move;' +
            '  box-shadow: 0 2px 8px rgba(0,0,0,0.3);' +
            '  min-width: 300px; max-width: 360px;' +
            '}' +
            '#cc-control-panel.cc-dragging { opacity: 0.8; }' +
            '.cc-panel-row { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }' +
            '.cc-status-dot {' +
            '  width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0;' +
            '  background: #909399;' +
            '}' +
            '.cc-status-dot.cc-running { background: #67c23a; animation: cc-pulse 1s infinite; }' +
            '.cc-status-dot.cc-waiting { background: #e6a23c; }' +
            '.cc-status-dot.cc-success { background: #67c23a; }' +
            '.cc-status-dot.cc-error { background: #f56c6c; }' +
            '.cc-status-dot.cc-idle { background: #909399; }' +
            '@keyframes cc-pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.4; } }' +
            '.cc-title { font-size: 13px; font-weight: 600; color: #409eff; }' +
            '.cc-status-text { flex: 1; font-size: 12px; color: #eee; }' +
            '.cc-hint { color: #999; font-size: 11px; line-height: 1.6; margin: 4px 0; }' +
            '.cc-log-area {' +
            '  margin-top: 8px; max-height: 120px; overflow-y: auto;' +
            '  background: rgba(0,0,0,0.3); border-radius: 4px; padding: 6px 8px;' +
            '  font-size: 10px; color: #ccc; white-space: pre-wrap; word-break: break-all;' +
            '}' +
            '.cc-log-area::-webkit-scrollbar { width: 4px; }' +
            '.cc-log-area::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.15); border-radius: 2px; }' +
            '.cc-btn-mini {' +
            '  cursor: pointer; background: rgba(255,255,255,0.15); color: #fff;' +
            '  border: 1px solid rgba(255,255,255,0.3); border-radius: 4px;' +
            '  padding: 2px 10px; font-size: 12px; margin-left: 4px;' +
            '}' +
            '.cc-btn-mini:hover { background: rgba(255,255,255,0.25); }' +
            '.cc-btn-action { background: #409eff; border-color: #409eff; margin-left: 0; }' +
            '.cc-btn-action:hover { background: #66b1ff; }' +
            '.cc-clock-row { justify-content: center; margin: 2px 0; }' +
            '.cc-clock-label { color: #999; font-size: 11px; margin-right: 8px; }' +
            // 等宽字体 + tabular-nums 让毫秒跳动时数字宽度稳定，不抖动
            '.cc-clock { color: #67c23a; font-size: 20px; font-weight: 600; letter-spacing: 1px;' +
            '  font-variant-numeric: tabular-nums; font-family: "SF Mono", Consolas, "Courier New", monospace; }' +
            '.cc-separator { border-top: 1px solid rgba(255,255,255,0.15); margin: 6px 0; }';
        if (typeof GM_addStyle !== 'undefined') {
            GM_addStyle(css);
        } else {
            var style = document.createElement('style');
            style.textContent = css;
            (document.head || document.documentElement).appendChild(style);
        }
    }

    function checkLocalOcrService() {
        var url = 'http://127.0.0.1:9898/health';
        var onError = function () {
            log('OCR', '本地服务未启动，请先运行 captcha/ddddocr_server.py');
            updatePanelState('OCR 服务未启动', 'error');
        };
        var onSuccess = function () {
            log('OCR', '本地识别服务已连接');
            updatePanelState('OCR 服务已就绪', 'success');
        };
        if (typeof GM_xmlhttpRequest !== 'undefined') {
            GM_xmlhttpRequest({
                method: 'GET', url: url, timeout: 2000,
                onload: function (r) {
                    try {
                        var resp = JSON.parse(r.responseText);
                        if (resp.status === 'ok') onSuccess();
                        else onError();
                    } catch (e) { onError(); }
                },
                onerror: onError, ontimeout: onError
            });
        } else {
            fetch(url).then(function (r) { return r.json(); })
                .then(function (resp) { if (resp.status === 'ok') onSuccess(); else onError(); })
                .catch(onError);
        }
    }

    // ==================== 服务器时间同步（经 Python 端代理，避开跨域） ====================
    // 思路：浏览器直接请求外部时间源会有跨域限制，故由本地 Python OCR 服务代理：
    // JS 仅调 http://127.0.0.1:9898/time，Python 端请求国家授时中心毫秒级接口，
    // 多次采样取中位偏移后返回校准时间戳。
    var serverTimeOffset = 0; // ms, positive = server ahead

    // 取本地 Python 时间接口的 JSON
    function gmGetJsonLocal(url, timeoutMs) {
        return new Promise(function (resolve, reject) {
            if (typeof GM_xmlhttpRequest !== 'undefined') {
                GM_xmlhttpRequest({
                    method: 'GET', url: url, timeout: timeoutMs || 8000,
                    onload: function (r) {
                        try { resolve(JSON.parse(r.responseText)); }
                        catch (e) { reject(new Error('响应解析失败')); }
                    },
                    onerror: function () { reject(new Error('本地服务连接失败')); },
                    ontimeout: function () { reject(new Error('本地服务超时')); }
                });
            } else {
                fetch(url).then(function (r) { return r.json(); }).then(resolve).catch(reject);
            }
        });
    }

    async function syncServerTime() {
        var offsetEl = document.getElementById('cc-time-offset');
        if (offsetEl) offsetEl.textContent = '校准中...';
        updatePanelState('时间校准中...', 'waiting');
        try {
            // 记录请求出发时刻，用于补偿「Python 返回到 JS 这段网络往返」
            var t0 = Date.now();
            var resp = await gmGetJsonLocal('http://127.0.0.1:9898/time?samples=5', 10000);
            var t1 = Date.now();
            if (!resp.success || !resp.server_time) {
                throw new Error(resp.message || '校准失败');
            }
            // Python 返回的 server_time 是「Python 发响应那一刻」的标准时间；
            // 补偿到 JS 当前：本地此刻 ≈ t0 + (t1-t0)/2（请求中点）
            var localMid = t0 + (t1 - t0) / 2;
            serverTimeOffset = resp.server_time - localMid;
            serverTimeOffset -= 30;  // 保留 30ms 抢购提前量补偿
            var direction = serverTimeOffset > 0 ? '服务器快' : '本机快';
            log('时间同步', 'offset=' + serverTimeOffset.toFixed(0) + 'ms (' + direction + Math.abs(serverTimeOffset).toFixed(0) + 'ms) rtt=' + resp.rtt + 'ms spread=' + resp.spread + 'ms');
            updatePanelState('时间已校准', 'success');
            if (offsetEl) {
                offsetEl.textContent = (serverTimeOffset > 0 ? '+' : '') + (serverTimeOffset / 1000).toFixed(2) + 's';
                offsetEl.title = '时钟偏移: ' + direction + Math.abs(serverTimeOffset).toFixed(0) + 'ms | rtt=' + resp.rtt + 'ms spread=' + resp.spread + 'ms';
            }
        } catch (e) {
            log('时间同步', '失败: ' + e.message + '（请确认 captcha 服务已启动）');
            updatePanelState('时间校准失败', 'error');
            if (offsetEl) offsetEl.textContent = '校准失败';
        }
    }

    function getServerTime() {
        return Date.now() + serverTimeOffset;
    }

    // ==================== 激活页面购买按钮 ====================
    // 修改 Vue 组件的产品数据，让页面上所有"已售罄"的按钮变为可点击
    function activatePageButtons() {
        function tryActivate() {
            var claudeBox = document.querySelector('.claude-code-box');
            var vue = claudeBox && claudeBox.__vue__;
            if (!vue || !Array.isArray(vue.allCardDataList) || vue.allCardDataList.length === 0) {
                setTimeout(tryActivate, 300);
                return;
            }
            vue.allCardDataList.forEach(function (item) {
                item.soldOut = false;
                item.canPurchase = true;
                item.disabled = false;
            });
            win.vueApp = vue;
            log('页面', '已激活所有购买按钮（soldOut=false）');
            updatePanelState('按钮已激活', 'success');
        }
        tryActivate();
    }

    function createControlPanel() {
        var panel = document.createElement('div');
        panel.id = 'cc-control-panel';
        panel.innerHTML =
            '<div class="cc-panel-row">' +
            '<div class="cc-status-dot cc-idle" id="cc-status-dot"></div>' +
            '<span class="cc-title">验证码自动识别</span>' +
            '</div>' +
            '<div class="cc-panel-row">' +
            '<span class="cc-status-text" id="cc-status-text">检测 OCR 服务中...</span>' +
            '<button type="button" class="cc-btn-mini" id="cc-recheck-btn">重检</button>' +
            '</div>' +
            '<div class="cc-separator"></div>' +
            '<div class="cc-panel-row">' +
            '<button type="button" class="cc-btn-mini cc-btn-action" id="cc-activate-btn">激活购买按钮</button>' +
            '<button type="button" class="cc-btn-mini cc-btn-action" id="cc-timesync-btn">校准时间</button>' +
            '<span id="cc-time-offset" style="color:#67c23a;font-size:11px;margin-left:auto;">未校准</span>' +
            '</div>' +
            '<div class="cc-panel-row cc-clock-row">' +
            '<span class="cc-clock-label">服务器时间</span>' +
            '<span class="cc-clock" id="cc-clock">--:--:--.---</span>' +
            '</div>' +
            '<div class="cc-separator"></div>' +
            '<div class="cc-hint">' +
            '验证码自动识别：弹出腾讯点选验证码时自动调用本地 ddddocr（端口 9898）识别并点击。' +
            '另可手动「激活购买按钮」（解除售罄）与「校准时间」（同步服务器时钟）。<br/>' +
            '需先启动 captcha/ddddocr_server.py（Windows 用 _win 版）。' +
            '</div>' +
            '<div class="cc-log-area" id="cc-log-area"></div>' +
            '<div style="text-align:right;font-size:10px;color:#999;padding:2px 4px 0 0;">v1.3.0</div>';

        document.body.appendChild(panel);

        document.getElementById('cc-recheck-btn').addEventListener('click', function () {
            updatePanelState('检测 OCR 服务中...', 'waiting');
            checkLocalOcrService();
        });

        document.getElementById('cc-activate-btn').addEventListener('click', function () {
            updatePanelState('激活按钮中...', 'running');
            activatePageButtons();
        });

        document.getElementById('cc-timesync-btn').addEventListener('click', function () {
            syncServerTime();
        });

        makeDraggable(panel);

        // 恢复位置（clamp 防止负值导致面板不可见）
        var savedPos = loadSetting('cc_panel_pos', null);
        if (savedPos) {
            try {
                var pos = JSON.parse(savedPos);
                var clamped = clampPanelPos(pos.left, pos.top, 300, 100);
                panel.style.left = clamped.left + 'px';
                panel.style.top = clamped.top + 'px';
                panel.style.right = 'auto';
            } catch (e) {}
        }
    }

    // ==================== 实时时钟（校准后的服务器时间） ====================
    function pad(n, w) { var s = String(n); while (s.length < (w || 2)) s = '0' + s; return s; }

    function updateClock() {
        var el = document.getElementById('cc-clock');
        if (!el) return;
        // getServerTime() = Date.now() + serverTimeOffset（校准后），未校准时 offset=0 显示本机时间
        var t = new Date(getServerTime());
        var hh = pad(t.getHours());
        var mm = pad(t.getMinutes());
        var ss = pad(t.getSeconds());
        var ms = pad(t.getMilliseconds(), 3);
        el.textContent = hh + ':' + mm + ':' + ss + '.' + ms;
    }

    function startClock() {
        updateClock();
        // ~40ms 刷新：毫秒位足够顺滑，又不至于过度占用 CPU
        setInterval(updateClock, 40);
    }

    function init() {
        injectStyles();
        createControlPanel();
        log('初始化', '验证码识别助手启动');
        checkLocalOcrService();
        startClock();
        // 关键：智谱页面的验证码是「内联渲染」到主页面的（不在 iframe 内），
        // 故主页面也必须启动解题器。解题器内部按元素存在性自检，无验证码时不动作。
        initCaptchaSolver();
    }

    // ==================== 启动 ====================
    // 不再按 host 区分 iframe/主页：两种情况都注入面板 + 启动解题器。
    // 解题器通过 findBgEl() 自检验证码是否存在，存在才识别。
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})(unsafeWindow);
