# AGENTS.md

Guidance for ZCode agents working in this repository.
Chinese must be used in conversations with users.

## What this is

A Tampermonkey **userscript** + local **Python OCR service** that automates grabbing
(subscribing to) the Zhipu **GLM Coding** plan on `*.bigmodel.cn/glm-coding*`.
There is **no build system, no `package.json`, no test suite** — do not invent one.

User-facing docs (read before changing behavior users rely on):
- `README.md` — install/usage, points users at `index.js`
- `UPDATE.md` — changelog for the `v2.x` (index-v2.js) line
- `captcha/readme.md` — OCR service API

## Repository layout

```
index.js            # Userscript v2.0.1 — DOM-based grabbing (original; README references this)
index-v2.js         # Userscript v2.3.3 — pure-API grabbing (actively developed; UPDATE.md tracks this)
captcha/
  ddddocr_server.py       # OCR Flask service, macOS/Linux original (port 9898)
  ddddocr_server_win.py   # Windows font-extended build — CROSS-PLATFORM, preferred
  requirements.txt        # ddddocr>=1.5.0, flask>=3.0, Pillow>=10.0
doc/                      # Install screenshots referenced by README (do not rename)
```

Two scripts ship in parallel. `index.js` is the DOM-driven original the README
instructs users to install; `index-v2.js` is the newer pure-API version
(`@description 纯接口抢购 - 无DOM依赖，直接API调用`) that the changelog tracks.
When editing, confirm which script a change targets and keep them in sync where the
behavior overlaps (especially the shared captcha-solver iframe logic).

## Commands

Userscript JS is edited in place — no compile/lint step. Verify userscript changes
by loading the file into Tampermonkey against `https://*.bigmodel.cn/glm-coding*`.

OCR service (run from `captcha/`):
```bash
pip install -r requirements.txt
python ddddocr_server_win.py        # Windows / cross-platform (preferred)
python ddddocr_server.py            # macOS / Linux original
python ddddocr_server.py --port 9000 --host 0.0.0.0 --debug   # options
curl http://127.0.0.1:9898/health   # expect {"status":"ok","engine":"ddddocr",...}
```
The Windows build scans `C:\Windows\Fonts` (msyh/simsun/simhei/simkai/simfang) plus
`$CAPTCHA_FONT_DIR`; the original only scans macOS font paths. Both expose identical
endpoints — `POST /click` (ttshitu-compatible) and `GET /health`.

## Architecture boundaries

- **Userscript ↔ OCR service**: scripts call `http://127.0.0.1:9898/click` via
  `GM_xmlhttpRequest` (declared in `@connect 127.0.0.1:9898`). The service is the
  only place captcha-solving logic lives; do not move OCR into the userscript.
- **Captcha iframe vs main page**: both scripts detect `gtimg.com` /
  `captcha.qcloud.com` hosts and run `initCaptchaSolver()` *inside the captcha
  iframe*, then `return` early. Main-page grabbing logic must stay gated behind
  the `inCaptchaFrame` check.
- **Grabbing flow (v2)**: time-sync → connection warmup → captcha pre-solve →
  `batch-preview` → `create-sign` (lock order, skip `pay-middle-page`) → Alipay
  QR popup. Token pre-store uses LIFO and is capped at 5.

## Conventions

- **Single IIFE per userscript**, `(function (win) { 'use strict'; ... })(...)`,
  with a `// ==UserScript==` header. No modules/bundlers.
- jQuery is `@require`d; v2 also requires `qrcode` and `crypto-js` from CDN.
- **Comments, UI text, and `console.log` labels are in Chinese** — match this when
  editing. Log lines use a styled `%c[Tag]` prefix.
- Persistence via Tampermonkey `GM_set/getValue` (fallback `localStorage`); v2 keys
  are prefixed `v2_` (e.g. `v2_anti_detect`).
- `@grant`/`@connect`/`@match` whitelists in the header must be updated whenever a
  new host or GM API is introduced.
- QR/payment popups use high `z-index` (≥ `2000000030`) to sit above the control
  panel — preserve this when touching popups.

## Platform / runtime gotchas

- Browser window must be **≥ 900px tall** or the QR popup won't render.
- Tell users **not to refresh** the grab page during peak load.
- The OCR service must be running *before* the grab; the script warns if unreachable.
- `.gitignore` excludes `CLAUDE.md`, `index-v-*.js`, and `captcha/proxy_api.txt` —
  do not commit these.
