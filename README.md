# GLM Coding 抢号工具

油猴（Tampermonkey）用户脚本 + 本地 Python OCR 服务，用于自动抢购智谱 **GLM Coding** 套餐。

项目提供两个独立脚本，按需选用：

| 脚本 | 定位 | 适合 |
|------|------|------|
| **`index.js`**（v1.3.0） | 纯验证码识别助手 | 只想自动过验证码、手动完成支付 |
| **`index-v2.js`**（v2.3.3） | 完整抢购流程（纯接口模式） | 想全自动：到点 → 验证码 → 锁单 → 支付二维码 |

> ⚠️ **重要提示**：智谱 GLM Coding 订阅长期供不应求，接口持续限流，高频请求可能适得其反，当前成功率较低。**请勿滥用**，可能连续数月也抢不到，建议耐心等待官方补充算力。

## 核心功能

### 验证码自动识别（两个脚本共用同一套 OCR 服务）
基于本地 ddddocr 引擎，自动识别腾讯点选验证码（支持旧版 `#slideBg` 与新版 `-dy` 点选）：
- HOG 特征 + 系统中文字体渲染匹配 + 全排列搜索
- 多路预处理 + OCR 加权投票、低置信二次校验
- 识别速度约 **100ms**，远快于云打码

### 完整抢购流程（`index-v2.js`）
- **纯接口模式**：不依赖 DOM，直接调用 `batch-preview` → `preview` → `create-sign`
- **自动锁单**：preview 成功直接调 create-sign，跳过 pay-middle-page 延迟，锁住订单后弹支付宝二维码
- **预存 token**：倒计时提前解验证码缓存 ticket，到点直发（LIFO，上限 5）
- **连接预热**：倒计时 30s 起每 30s 发 batch-preview 预热连接
- **服务器时钟校准**：经 Python 端代理国家授时中心毫秒级时间源，避开浏览器跨域
- **调剂模式**：主选套餐售罄自动切换其他已勾选套餐
- **控流 / 防检测**：可对齐整 10 秒边界发请求、遇 555/500 自动降速
- **可拖拽控制面板**：套餐、档位、时间、状态、实时时钟一目了然，位置自动记忆

### 验证码助手额外能力（`index.js`）
- 悬浮窗显示 OCR 服务状态、**校准后的服务器时间（时分秒毫秒）**
- 一键「激活购买按钮」（解除页面售罄锁定）
- 一键「校准时间」

## 前置条件

- Chrome / Edge 浏览器
- [Tampermonkey](https://www.tampermonkey.net/) 扩展
- 运行本地 OCR 服务，二选一：
  - **方式 A（推荐，免装 Python）**：直接用打包好的 [exe](#方式-a免装-python用-exe)
  - **方式 B**：Python 3.8+，`pip install -r captcha/requirements.txt`

## 安装步骤

### 1. 启动本地 OCR 服务

#### 方式 A（免装 Python，用 exe）

下载或自行打包单文件 exe：

```bash
# 自行打包（需 Python + PyInstaller）
cd captcha
build_exe.bat                 # 产物：dist\glm-captcha-server.exe
```

运行：

```bat
glm-captcha-server.exe        REM 默认 127.0.0.1:9898
glm-captcha-server.exe --port 9000
```

#### 方式 B（用 Python）

```bash
cd captcha
pip install -r requirements.txt
python ddddocr_server_win.py      # Windows / 跨平台（推荐）
# python ddddocr_server.py        # macOS / Linux 原版（字体扫描仅 macOS）
```

依赖：`ddddocr>=1.5.0`、`flask>=3.0`、`Pillow>=10.0`

#### 验证服务

```bash
curl http://127.0.0.1:9898/health
# {"status":"ok","engine":"ddddocr","fonts":16}
```

![运行验证码识别服务](doc/4.运行验证码识别程序%20不熟悉python的让AI协助你.png)

> 脚本启动时会自动检测本地 OCR 服务，未启动会提示。

### 2. 安装油猴脚本

#### 2.1 开启 Tampermonkey 高级模式

1. Tampermonkey 图标 → **管理面板** → **设置**
2. **配置模式** 切换为 **高级**

![Tampermonkey 设置](doc/1.脚本设置.png)

3. **安全** 设置中，**允许访问文件网址** 设为 **开启**

![安全设置](doc/2.脚本设置.png)

#### 2.2 允许页面重定向（可选）

最新代码内部会开小弹窗，可不设置；多窗口抢购建议开启（会额外 `window.open` 弹二维码，更醒目）。

![允许重定向](doc/5.允许重定向.png)

#### 2.3 导入脚本

**方式一：从文件导入**
1. Tampermonkey **管理面板** → **实用工具**
2. **从文件导入** 选择 `index.js`（验证码助手）或 `index-v2.js`（完整抢购）

**方式二：手动创建**
1. Tampermonkey **管理面板** → **+** 新建
2. 粘贴脚本全部内容，`Ctrl+S` 保存

## 使用方法

### 验证码助手（`index.js`）

访问智谱 GLM Coding 页面（脚本匹配 `https://*.bigmodel.cn/*`）。页面弹出腾讯点选验证码时，脚本自动调本地 OCR 识别并点击，失败自动刷新换图重试。悬浮窗可手动：
- **激活购买按钮**：解除页面售罄锁定
- **校准时间**：显示校准后的服务器时间

### 完整抢购（`index-v2.js`）

访问抢购页（匹配 `https://*.bigmodel.cn/glm-coding*`），在控制面板设置套餐 / 档位 / 目标时间，勾选 **锁单**，提前打开支付宝扫码页，点 **开始抢购**，脚本到点自动完成全流程。

| 控制面板元素 | 说明 |
|------|------|
| 倒计时 / 实时时钟 | 距抢购剩余秒数 / 校准后的服务器时间 |
| 月 / 季 / 年 | 套餐类型 |
| 时间输入框 | 抢购目标时间（默认 10:00:00） |
| Lite / Pro / Max | 产品档位 |
| 开始 / 停止 | 控制抢购运行 |
| 锁单 | preview 成功直接调 create-sign |
| 预存 | 提前解验证码缓存 ticket |

可提前设一个已过的时间点触发流程，验证脚本是否正常工作。

![效果验证](doc/6.效果验证png.png)

## 验证码识别服务

本地 ddddocr 服务识别流程：

1. 检测验证码图中所有汉字区域
2. 每区域多路预处理 + OCR 加权投票
3. HOG 特征 + 系统中文字体渲染匹配
4. 全排列搜索最优分配，低置信二次校验

接口（两个服务实现一致）：

| 端点 | 方法 | 说明 |
|------|------|------|
| `/click` | POST | 点选验证码识别（ttshitu 兼容格式） |
| `/health` | GET | 健康检查 |
| `/time` | GET | 服务器时间同步（代理国家授时中心毫秒级时间源，避开浏览器跨域） |

详细说明见 [captcha/readme.md](captcha/readme.md)。

## 注意事项

- 抢购前 **不要刷新页面**，高峰期页面可能无法加载
- 提前进入界面，确保页面数据加载完成
- 本地 OCR 服务需在抢购前启动
- 浏览器窗口高度 **不低于 900px**，否则二维码弹窗可能无法显示
- 能否抢到仍需运气，建议提前做好准备

## 文件结构

```
plan_grabber/
├── index.js              # 油猴脚本 - 验证码识别助手（支持旧版/新版-dy 点选）
├── index-v2.js           # 油猴脚本 - 完整抢购流程（纯接口模式）
├── README.md             # 本文件
├── UPDATE.md             # 更新日志（v2.x）
├── doc/                  # 安装截图
├── template/             # 测试用验证码样本
└── captcha/
    ├── ddddocr_server.py     # OCR 服务（macOS / Linux 原版）
    ├── ddddocr_server_win.py # OCR 服务（Windows / 跨平台，推荐）
    ├── build_exe.bat         # 一键打包为单文件 exe
    ├── requirements.txt      # Python 依赖
    └── readme.md             # 服务接口文档（/click、/health、/time）
```

## 免责声明

本项目仅用于**本地 OCR、自动化辅助及技术学习与研究**，请务必遵守目标网站（智谱 BigModel）的服务条款以及所在地的相关法律法规，**因使用本脚本产生的一切后果由使用者自行承担**。
