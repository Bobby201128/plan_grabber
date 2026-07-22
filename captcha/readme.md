# ddddocr 点选验证码识别服务

本地 HTTP 服务，替代图鉴 (ttshitu) API，识别延迟从 ~4s 降至 <100ms。

## 启动

```bash
python ddddocr_server.py
```

服务启动后监听 `http://127.0.0.1:9898`。

可选参数：

```bash
python ddddocr_server.py --port 9000   # 指定端口
python ddddocr_server.py --host 0.0.0.0  # 允许外部访问
python ddddocr_server.py --debug       # debug 模式
```

## 接口

### POST /click

识别点选验证码，返回格式与图鉴 API 兼容。

```json
// 请求
POST http://127.0.0.1:9898/click
Content-Type: application/json

{
  "image": "<图片 base64>",
  "remark": "大中小"
}

// 响应
{
  "success": true,
  "data": {
    "result": "x1,y1|x2,y2|x3,y3",
    "id": ""
  }
}
```

### GET /health

健康检查。

```json
{"status": "ok", "engine": "ddddocr"}
```

### GET /time

服务器时间同步（由 Python 端代理请求国家授时中心毫秒级接口，避开浏览器跨域）。
多次采样取中位偏移，返回校准后的毫秒时间戳。

```bash
curl "http://127.0.0.1:9898/time?samples=5"
```

| 参数 | 默认 | 说明 |
|------|------|------|
| `samples` | 5 | 采样次数（1~10），越多越稳但越慢 |

```json
// 响应
{
  "success": true,
  "server_time": 1784736492514,   // 校准后的服务器毫秒时间戳(UTC)
  "rtt": 55,                       // 最佳样本往返延迟(ms)
  "spread": 10,                    // 样本离散度(ms)，越小越可信
  "samples": 5,
  "source": "syiban_bjtime"
}
```

时间源：`http://time.syiban.com/get_bjtime_syhaomiao.php`（响应体为 `Newtime` + base64 北京时间，UTC+8，精度到毫秒）。
