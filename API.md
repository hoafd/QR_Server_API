# Tài liệu Tích hợp QR Server API (`v1`)

Tài liệu tham khảo đầy đủ cho toàn bộ REST API của **QR Server Studio** (giải mã QR đa tầng chống nghẽn, tạo mã QR tùy biến + chèn logo, xử lý hàng loạt và giám sát hệ thống).

> **Xem trực quan & thử API ngay trên trình duyệt:**
> - Trang Hướng dẫn API tiếng Việt (có Live Tester + sinh code mẫu tự động): **`http://localhost:3717/guide`**
> - Tài liệu OpenAPI 3.0 tương tác (Swagger UI): **`http://localhost:3717/docs`**
> - OpenAPI JSON Spec: **`http://localhost:3717/docs/json`**

---

## Mục lục

1. [Thông tin chung & Địa chỉ gốc (Base URL)](#1-thông-tin-chung--địa-chỉ-gốc-base-url)
2. [Xác thực (Authentication)](#2-xác-thực-authentication)
3. [Giới hạn tần suất (Rate Limit) & Header phản hồi](#3-giới-hạn-tần-suất-rate-limit--header-phản-hồi)
4. [Giải mã 1 ảnh — `POST /v1/qr/decode`](#4-giải-mã-1-ảnh--post-v1qrdecode)
5. [Giải mã hàng loạt — `POST /v1/qr/decode/batch`](#5-giải-mã-hàng-loạt--post-v1qrdecodebatch)
6. [Tạo mã QR — `GET /v1/qr/generate` & `POST /v1/qr/generate`](#6-tạo-mã-qr--get-v1qrgenerate--post-v1qrgenerate)
7. [Tạo mã QR hàng loạt — `POST /v1/qr/generate/batch`](#7-tạo-mã-qr-hàng-loạt--post-v1qrgeneratebatch)
8. [Hệ thống, Health Check & Giám sát](#8-hệ-thống-health-check--giám-sát)
9. [Định dạng Payload có cấu trúc (Structured Payloads)](#9-định-dạng-payload-có-cấu-trúc-structured-payloads)
10. [Sức tải thực tế (1 lõi vs 4 lõi) & Cấu hình chống nghẽn](#10-sức-tải-thực-tế-1-lõi-vs-4-lõi--cấu-hình-chống-nghẽn)
11. [Bảng mã lỗi HTTP & Chiến lược thử lại (Retry)](#11-bảng-mã-lỗi-http--chiến-lược-thử-lại-retry)

---

## 1. Thông tin chung & Địa chỉ gốc (Base URL)

| Môi trường | Base URL mặc định | Ghi chú |
| :--- | :--- | :--- |
| Máy cục bộ (Local) | `http://localhost:3717` | Đổi cổng qua `PORT` trong `.env` hoặc `--port` |
| Mạng Tailscale / LAN (HTTP) | `http://<IP-Tailscale>:3717` | Cần mở Windows Firewall (`check-network.bat`) |
| Tailscale HTTPS (khuyên dùng cho Mobile) | `https://<tên-máy>.<tailnet>.ts.net` | Chạy `tailscale serve --bg 3717` (không cần mở Firewall, bật được Camera) |

- Định dạng trao đổi dữ liệu: `application/json`, `multipart/form-data`, hoặc raw binary `image/*`.
- Bảng mã ký tự: `UTF-8`.

---

## 2. Xác thực (Authentication)

- Mặc định khi `API_KEYS` trong file `.env` **để trống**, toàn bộ API mở ở chế độ Local/Demo (không yêu cầu khóa).
- Khi bạn cấu hình `API_KEYS=key1,key2` trong `.env`, tất cả endpoint dưới `/v1/*` bắt buộc phải gửi kèm **1 trong 2** header sau:
  - `X-API-Key: <your-api-key>`
  - `Authorization: Bearer <your-api-key>`
- Các endpoint kiểm tra hệ thống (`/healthz`, `/readyz`, `/metrics`, `/`, `/guide`, `/docs`) luôn mở để Load Balancer / Docker healthcheck hoạt động bình thường.

---

## 3. Giới hạn tần suất (Rate Limit) & Header phản hồi

### Rate Limit
- Mặc định: **`120` yêu cầu / `60 giây`** cho mỗi IP (hoặc mỗi API Key nếu bật xác thực), áp dụng cho nhóm `/v1/qr/*`.
- Thay đổi bằng `RATE_LIMIT_MAX` và `RATE_LIMIT_WINDOW_MS` trong `.env`.

### Các Response Header hữu ích

| Header | Ý nghĩa |
| :--- | :--- |
| `X-Cache` | `HIT` (trả tức thì từ SHA-256 LRU Cache hoặc Single-Flight) hoặc `MISS` (vừa xử lý mới) |
| `X-Process-Time-Ms` | Thời gian xử lý thực tế (ms) |
| `ETag` | Mã định danh nội dung cho ảnh QR được tạo (dùng cùng `If-None-Match` để nhận `304 Not Modified`) |
| `Retry-After` | Số giây khuyến nghị chờ trước khi gửi lại khi gặp `429` hoặc `503` |
| `X-RateLimit-Limit` / `Remaining` / `Reset` | Trạng thái hạn mức Rate Limit hiện tại |

---

## 4. Giải mã 1 ảnh — `POST /v1/qr/decode`

Giải mã 1 hoặc nhiều mã QR từ 1 file ảnh duy nhất qua chuỗi 4 tầng chống nghẽn:
1. **Stage 1 (`fast-zxing`)**: ZXing WASM tốc độ cao (~8–15 ms).
2. **Stage 2 (`sharp-zxing`)**: Sharp tiền xử lý (tăng tương phản, đảo màu, xoay, bổ sung Quiet Zone).
3. **Stage 3 (`zbar-gray`)**: ZBar grayscale cho mã bị méo/thiếu nét.
4. **Stage 4 (`wechat-sr` / `sahi`)**: WeChat CNN + Super-Resolution & cắt lưới SAHI 2×2 cho QR siêu nhỏ hoặc mờ nặng.

### Các cách gửi dữ liệu (chọn 1 trong 3)

| Cách gửi | `Content-Type` | Mô tả |
| :--- | :--- | :--- |
| **A. Multipart File** | `multipart/form-data` | Field `file` chứa ảnh; kèm các field tùy chọn `multi`, `enableHardFallback`, `parsePayload` |
| **B. JSON (Base64 / DataURI / URL)** | `application/json` | `{ "url": "..." }` hoặc `{ "base64": "..." }` hoặc `{ "dataUri": "data:image/png;base64,..." }` |
| **C. Raw Binary** | `image/png`, `image/jpeg`, `image/webp`... | Gửi trực tiếp byte ảnh trong body; truyền tham số qua Query String |

### Tham số tùy chọn (Query String, Multipart Field hoặc JSON Body)

| Tham số | Kiểu | Mặc định | Mô tả |
| :--- | :---: | :---: | :--- |
| `multi` | `boolean` | `false` | `true` để tìm và trả về toàn bộ các mã QR có trong cùng 1 ảnh |
| `enableHardFallback` | `boolean` | `true` | `false` để chỉ chạy tầng nhanh (tăng tốc độ tối đa khi bỏ qua ảnh quá khó) |
| `parsePayload` | `boolean` | `true` | Tự động phân tích nội dung QR thành object có cấu trúc (`url`, `wifi`, `vcard`, `vietqr`, ...) |

### Ví dụ gọi API

**cURL (Upload file):**
```bash
curl -X POST "http://localhost:3717/v1/qr/decode" \
  -H "X-API-Key: your-key" \
  -F "file=@qr-sample.png" \
  -F "multi=false" \
  -F "enableHardFallback=true"
```

**cURL (Raw binary nhanh nhất — không tốn overhead Base64/Multipart):**
```bash
curl -X POST "http://localhost:3717/v1/qr/decode?multi=false" \
  -H "Content-Type: image/png" \
  --data-binary "@qr-sample.png"
```

**cURL (Giải mã từ URL ảnh công khai — có lớp bảo vệ chống SSRF):**
```bash
curl -X POST "http://localhost:3717/v1/qr/decode" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://example.com/qr.png","multi":false}'
```

**JavaScript (`fetch`):**
```js
const form = new FormData();
form.append('file', fileInput.files[0]);
form.append('multi', 'false');

const res = await fetch('http://localhost:3717/v1/qr/decode', {
  method: 'POST',
  body: form,
});
const data = await res.json();
console.log(data);
```

**Python (`requests`):**
```python
import requests

with open("qr-sample.png", "rb") as f:
    r = requests.post(
        "http://localhost:3717/v1/qr/decode",
        files={"file": ("qr-sample.png", f, "image/png")},
        data={"multi": "false", "enableHardFallback": "true"},
        timeout=15,
    )
print(r.status_code, r.json())
```

### Phản hồi thành công (`HTTP 200 OK`)

```json
{
  "ok": true,
  "count": 1,
  "codes": [
    {
      "text": "https://example.com",
      "format": "QRCode",
      "eccLevel": "M",
      "position": {
        "topLeft": { "x": 40, "y": 40 },
        "topRight": { "x": 280, "y": 40 },
        "bottomRight": { "x": 280, "y": 280 },
        "bottomLeft": { "x": 40, "y": 280 }
      },
      "parsed": {
        "type": "url",
        "url": "https://example.com",
        "host": "example.com",
        "protocol": "https:"
      }
    }
  ],
  "engine": "fast-zxing",
  "stage": 1,
  "imageMeta": {
    "width": 320,
    "height": 320,
    "format": "png"
  },
  "durationMs": 10.82,
  "cached": false
}
```

### Khi ảnh hợp lệ nhưng không có mã QR (`HTTP 422 Unprocessable Entity`)

```json
{
  "ok": false,
  "error": "NO_QR_FOUND",
  "message": "Không tìm thấy mã QR trong ảnh",
  "codes": [],
  "engine": "none",
  "stage": 4,
  "durationMs": 420.5,
  "cached": false
}
```

---

## 5. Giải mã hàng loạt — `POST /v1/qr/decode/batch`

Giải mã nhiều ảnh trong 1 request duy nhất (tối đa `MAX_BATCH_DECODE`, mặc định **`15`** ảnh/lượt).
- Server tự giới hạn độ đồng thời theo số lõi CPU (`concurrency = min(4, WORKER_THREADS)`) để không gây nghẽn hàng đợi.
- **Partial Success:** Nếu 1 ảnh bị hỏng hoặc không có mã QR, các ảnh còn lại vẫn được giải mã bình thường và trả về trong mảng `results`.

### Cách gửi
- **Multipart:** gửi nhiều file (có thể dùng chung tên field `files` hoặc `file`).
- **JSON:**
  ```json
  {
    "multi": false,
    "enableHardFallback": true,
    "parsePayload": true,
    "items": [
      { "id": "img-1", "url": "https://example.com/a.png" },
      { "id": "img-2", "base64": "iVBORw0KGgoAAAANS..." }
    ]
  }
  ```

### Ví dụ cURL

```bash
curl -X POST "http://localhost:3717/v1/qr/decode/batch" \
  -F "files=@anh-1.png" \
  -F "files=@anh-2.jpg" \
  -F "multi=false"
```

### Phản hồi (`HTTP 200 OK`)

```json
{
  "ok": true,
  "total": 2,
  "succeeded": 1,
  "failed": 1,
  "durationMs": 95.4,
  "results": [
    {
      "id": "anh-1.png",
      "filename": "anh-1.png",
      "ok": true,
      "count": 1,
      "codes": [{ "text": "https://example.com", "format": "QRCode" }],
      "engine": "fast-zxing",
      "stage": 1,
      "durationMs": 11.2,
      "cached": false
    },
    {
      "id": "anh-2.jpg",
      "filename": "anh-2.jpg",
      "ok": false,
      "error": "NO_QR_FOUND",
      "statusCode": 422,
      "message": "Không tìm thấy mã QR trong ảnh"
    }
  ]
}
```

---

## 6. Tạo mã QR — `GET /v1/qr/generate` & `POST /v1/qr/generate`

Hỗ trợ xuất trực tiếp ảnh nhị phân (`png`, `svg`, `webp`) có `ETag` + `Cache-Control: public, max-age=86400` hoặc trả JSON chứa chuỗi Base64 (`dataUrl`).

### Tham số hỗ trợ

| Tham số | Kiểu | Mặc định | Giới hạn / Giá trị hợp lệ |
| :--- | :---: | :---: | :--- |
| `data` | `string` | — | Văn bản / URL cần mã hóa (tối đa `2953` bytes UTF-8). Bắt buộc nếu không dùng `type` + `payload` |
| `type` | `string` | `text` | `text`, `url`, `wifi`, `vcard`, `email`, `phone`, `geo` |
| `payload` | `object` / JSON string | — | Dữ liệu có cấu trúc đi kèm `type` (xem [Mục 9](#9-định-dạng-payload-có-cấu-trúc-structured-payloads)) |
| `format` | `string` | `png` | `png`, `svg`, `webp`, `dataUrl` |
| `size` | `integer` | `300` | Từ `64` đến `2048` px |
| `margin` | `integer` | `4` | Viền trắng (Quiet Zone): `0` đến `16` module |
| `ecc` | `string` | `M` | `L` (7%), `M` (15%), `Q` (25%), `H` (30% — **tự động bật khi có logo**) |
| `fgColor` | `string` | `#000000` | Mã màu Hex (`#RGB`, `#RRGGBB`, `#RRGGBBAA`) |
| `bgColor` | `string` | `#ffffff` | Mã màu Hex |
| `logo` / `logoBase64` / `logoUrl` | File / Base64 / URL | — | Chỉ dùng với `POST`: chèn logo vào tâm mã QR (hỗ trợ PNG/JPEG/WebP, có chống SSRF cho `logoUrl`) |

### Ví dụ `GET /v1/qr/generate` (nhúng trực tiếp vào thẻ `<img>` hoặc tải file)

```html
<img src="http://localhost:3717/v1/qr/generate?data=https%3A%2F%2Fexample.com&size=320&format=png" alt="QR Code" />
```

```bash
curl "http://localhost:3717/v1/qr/generate?data=Hello%20QR&format=svg&size=300" -o qr.svg
```

### Ví dụ `POST /v1/qr/generate` (JSON — tạo QR Wi-Fi trả về `dataUrl`)

```bash
curl -X POST "http://localhost:3717/v1/qr/generate" \
  -H "Content-Type: application/json" \
  -d '{
    "type": "wifi",
    "payload": {
      "ssid": "OfficeWiFi",
      "password": "matkhau123",
      "encryption": "WPA"
    },
    "size": 384,
    "fgColor": "#0f172a",
    "bgColor": "#ffffff",
    "format": "dataUrl"
  }'
```

**Phản hồi khi `format: "dataUrl"`:**
```json
{
  "ok": true,
  "format": "dataUrl",
  "dataUrl": "data:image/png;base64,iVBORw0KGgoAAAANS...",
  "etag": "\"a1b2c3d4e5f60718293a4b5c\"",
  "cached": false,
  "durationMs": 14.2
}
```

### Ví dụ `POST /v1/qr/generate` (Multipart kèm Logo ở giữa)

```bash
curl -X POST "http://localhost:3717/v1/qr/generate" \
  -F "data=https://github.com/hoafd/QR_Server_API" \
  -F "size=480" \
  -F "format=png" \
  -F "logo=@brand-logo.png" \
  -o qr-with-logo.png
```

---

## 7. Tạo mã QR hàng loạt — `POST /v1/qr/generate/batch`

Sinh tối đa `MAX_BATCH_GENERATE` (mặc định **`50`**) mã QR trong 1 request JSON. Mỗi phần tử hỗ trợ `format`: `dataUrl` (mặc định), `svg`, hoặc `webp`.

```bash
curl -X POST "http://localhost:3717/v1/qr/generate/batch" \
  -H "Content-Type: application/json" \
  -d '{
    "items": [
      { "id": "ticket-1", "data": "https://example.com/t/1", "format": "dataUrl", "size": 256 },
      { "id": "ticket-2", "type": "phone", "payload": { "number": "+84901234567" }, "format": "svg" }
    ]
  }'
```

---

## 8. Hệ thống, Health Check & Giám sát

| Phương thức & Đường dẫn | Xác thực | Mục đích |
| :--- | :---: | :--- |
| `GET /healthz` | Không | Liveness probe — trả `{ "status": "ok", "uptimeSec": ..., "timestamp": "..." }` |
| `GET /readyz` | Không | Readiness probe — trả `200 OK` khi sẵn sàng, tự chuyển `503` khi chạm ngưỡng quá tải |
| `GET /v1/stats` | Có (nếu bật `API_KEYS`) | Trả JSON thông số trực tiếp: RAM (RSS/Heap), Event Loop delay & utilization, Piscina threads/queue/completed, Cache hits/misses và cấu hình giới hạn |
| `GET /metrics` | Không | Xuất chỉ số chuẩn **Prometheus** (`qr_http_requests_total`, `qr_pool_queue_size`, `qr_cache_hits_total`, ...) |
| `GET /guide` | Không | Trang Hướng dẫn API tiếng Việt trực tiếp trên Web |
| `GET /docs` | Không | Giao diện Swagger UI |

---

## 9. Định dạng Payload có cấu trúc (Structured Payloads)

Khi dùng `POST /v1/qr/generate` với `type` + `payload`, server tự dựng chuỗi chuẩn quốc tế:

| `type` | Ví dụ `payload` | Chuỗi QR sinh ra |
| :--- | :--- | :--- |
| `url` | `{ "url": "https://example.com" }` | `https://example.com` |
| `wifi` | `{ "ssid": "MyWiFi", "password": "secret", "encryption": "WPA", "hidden": false }` | `WIFI:T:WPA;S:MyWiFi;P:secret;H:false;;` |
| `vcard` | `{ "fullName": "Nguyen Van A", "org": "ABC", "phone": "+84901234567", "email": "a@abc.vn" }` | `BEGIN:VCARD\nVERSION:3.0\n...` |
| `email` | `{ "to": "hi@abc.vn", "subject": "Hello", "body": "Hi!" }` | `mailto:hi@abc.vn?subject=Hello&body=Hi!` |
| `phone` | `{ "number": "+84901234567" }` | `tel:+84901234567` |
| `geo` | `{ "latitude": 10.7769, "longitude": 106.7009 }` | `geo:10.7769,106.7009` |

Khi **giải mã** (`parsePayload=true`), server còn nhận diện thêm chuẩn **VietQR / EMVCo** (trích xuất mã ngân hàng, số tài khoản, số tiền, nội dung chuyển khoản nếu có).

---

## 10. Sức tải thực tế (1 lõi vs 4 lõi) & Cấu hình chống nghẽn

### Công thức hàng đợi tự động
Server sử dụng công thức an toàn mặc định:
- `WORKER_THREADS` = `min(4, max(1, CPU_CORES - 1))`
- `WORKER_MAX_QUEUE` = `WORKER_THREADS × 6` (tức **6** trên máy 1 lõi, **24** trên máy 4 lõi)

### Kết quả đo thực tế trên chế độ 1 lõi CPU (`WORKER_THREADS=1`)

| Loại ảnh đầu vào | Thời gian TB / ảnh | Sức tải tối đa (1 lõi) |
| :--- | :---: | :---: |
| Ảnh trùng lặp (LRU Cache HIT) | `~0.3 ms` | **~900 – 2.800 req/giây** |
| Ảnh QR rõ, cỡ 320–800px (Stage 1) | `~8 – 11 ms` | **~90 – 120 ảnh/giây** |
| Ảnh chụp điện thoại thật 2–12 MP (JPEG) | `~40 – 90 ms` | **~12 – 25 ảnh/giây** |
| Ảnh lớn 1800px có QR nhỏ ở góc | `~100 – 500 ms` | **~2 – 10 ảnh/giây** |
| Ảnh không có QR / quá mờ (quét hết 4 tầng) | `~900 – 1.500 ms` | **~0.7 – 1.1 ảnh/giây** |

> **Lưu ý quan trọng về con số `24`:**
> - `WORKER_MAX_QUEUE=24` là mức an toàn cho **4 lõi CPU** (`4 × 6`).
> - Trên **1 lõi CPU**, **không nên** ép hàng đợi lên `24`: nếu gặp đợt 24 ảnh khó/không có QR (`~1s/ảnh`), các ảnh sau sẽ chờ quá `WORKER_TASK_TIMEOUT_MS=10000` (10s) gây lỗi `504 Timeout` và ngốn ~120–240 MB RAM.
> - Để trống `WORKER_MAX_QUEUE=` trong `.env` để server tự chọn **`6`** trên 1 lõi (hoặc đặt thủ công `6`–`8`).

### Cấu hình `.env` khuyến nghị cho VPS 1 lõi (1 vCPU / 1 GB RAM)

```env
WORKER_THREADS=1
WORKER_MIN_THREADS=1
WORKER_MAX_QUEUE=6
MAX_BATCH_DECODE=8
MAX_RSS_MB=768
MAX_HEAP_USED_MB=384
```

---

## 11. Bảng mã lỗi HTTP & Chiến lược thử lại (Retry)

Mọi phản hồi lỗi đều tuân theo JSON thống nhất:
```json
{
  "ok": false,
  "error": "ERROR_CODE",
  "message": "Mô tả chi tiết lỗi"
}
```

| HTTP Status | Mã `error` | Nguyên nhân | Có nên Retry? |
| :---: | :--- | :--- | :---: |
| `400` | `BAD_REQUEST` / `VALIDATION_ERROR` / `BATCH_LIMIT_EXCEEDED` | Thiếu tham số, sai kiểu dữ liệu hoặc vượt số ảnh tối đa trong batch | Không |
| `401` | `UNAUTHORIZED` | Thiếu hoặc sai `X-API-Key` / `Bearer` token | Không |
| `403` | `SSRF_BLOCKED` | URL ảnh trỏ về localhost, IP nội bộ hoặc cloud metadata | Không |
| `413` | `FILE_TOO_LARGE` | Ảnh vượt quá `MAX_FILE_SIZE_MB` (mặc định 10 MB) | Không (nén ảnh trước) |
| `415` | `UNSUPPORTED_MEDIA_TYPE` / `INVALID_IMAGE` | Dữ liệu không phải ảnh hợp lệ (kiểm tra bằng magic bytes) hoặc vượt quá `16 MP` | Không |
| `422` | `NO_QR_FOUND` | Ảnh hợp lệ nhưng không tìm thấy mã QR nào | Không |
| `429` | `RATE_LIMITED` | Gửi quá hạn mức Rate Limit | **Có** — đợi theo `Retry-After` |
| `502` | `REMOTE_FETCH_ERROR` | Không tải được ảnh từ URL đích | **Có** (tối đa 1–2 lần) |
| `503` | `QUEUE_OVERLOADED` / `SERVICE_UNAVAILABLE` | Server đang tự xả tải bảo vệ hệ thống khi hàng đợi hoặc RAM/CPU chạm ngưỡng | **Có** — exponential backoff theo `Retry-After` |
| `504` | `TIMEOUT` | Ảnh xử lý vượt quá `WORKER_TASK_TIMEOUT_MS` (10 giây) | Tùy chọn (giảm size ảnh hoặc tắt `enableHardFallback`) |
