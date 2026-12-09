# Giai đoạn 3: Báo cáo Triển khai Mã nguồn (Core Engine, API Server & Web Hybrid UI)

**Trạng thái:** Hoàn thành 100% và đã kiểm tra thông tuyến (End-to-End Smoke Test) giữa Web UI, Fastify Server và Piscina Worker Pool.

---

## 1. Các Module đã Hoàn thiện

### A. Core QR Engine & Worker Pool (Agent 3 — Core QR Engine Engineer)
1. **[`src/services/payload-parser.js`](../src/services/payload-parser.js):**
   - Tự động phân tích nội dung QR thành dữ liệu có cấu trúc: `vietqr` (EMVCo TLV `000201` + `A000000727` bóc tách mã ngân hàng BIN, số tài khoản, số tiền, nội dung), `wifi`, `vcard` (hỗ trợ RFC 6350), `email`, `phone`, `geo`, `url`, `text`.
   - Cung cấp `buildQrPayload()` để dựng chuỗi QR chuẩn từ dữ liệu form.
2. **[`src/workers/cascade-decoder.js`](../src/workers/cascade-decoder.js):**
   - Tải **`zxing-wasm/reader` 100% offline** từ `node_modules` qua `prepareZXingModule({ overrides: { wasmBinary } })`, không phụ thuộc CDN ngoài.
   - Chuỗi giải mã 4 tầng tự động leo thang khi gặp ảnh khó:
     - **Tầng 1 (`fast-zxing`):** Xoay EXIF, thu nhỏ $\le 1000\text{px}$, đọc nhanh (~5–15 ms), thoát sớm ngay khi đọc được.
     - **Tầng 2 (`enhanced-zxing`):** Thêm viền trắng Quiet Zone 30px (và thử cả viền tối cho QR đảo màu), chuyển ảnh xám + `normalize` + `sharpen`, phóng 2× cho ảnh nhỏ $< 300\text{px}$, bật `LocalAverage`, `tryHarder`, `tryRotate`, `tryInvert`, `tryDenoise`.
     - **Tầng 3 (`zbar-gray`):** Đẩy buffer xám 1 byte/pixel vào `@undecaf/zbar-wasm` (`scanGrayBuffer`).
     - **Tầng 4 (`hard-fallback`):** Lazy-load `qr-scanner-wechat` (OpenCV + WeChat CNN/SR) cho ảnh mờ/nghiêng nặng, và chạy **SAHI 2×2 ô gối đầu (overlap 20%)** cho ảnh độ phân giải lớn ($\ge 1200\text{px}$) có QR siêu nhỏ ở góc.
   - Khóa `limitInputPixels: 16_777_216` (16 MP), `pages: 1`, `failOn: 'error'` trên mọi lời gọi `sharp`.
3. **[`src/workers/qr-generator.js`](../src/workers/qr-generator.js):**
   - Tạo mã QR định dạng `png`, `svg`, `webp`, `dataUrl`, tùy biến màu, lề, kích thước `64–2048px`.
   - Khi chèn logo, tự động nâng mức sửa lỗi lên **`H` (30%)** và đặt đệm trắng bo góc (~20% diện tích QR) sau logo để giữ tỷ lệ quét thành công cao.
4. **[`src/workers/qr-worker.js`](../src/workers/qr-worker.js) & [`src/services/qr-pool.js`](../src/services/qr-pool.js):**
   - Ép `sharp.concurrency(1)` và `sharp.cache(false)` ngay khi khởi động mỗi worker thread để tránh tranh chấp CPU với libvips.
   - Dùng **zero-copy `ArrayBuffer` transfer** (`transferList` & `Piscina.move`), `AbortSignal.timeout(10s)`, **SHA-256 LRU Cache**, **Single-Flight deduplication** và chặn hàng đợi đầy sớm bằng HTTP `503`.

### B. Fastify v5 API Server & Bảo mật (Agent 4 — API Server Engineer)
1. **[`src/app.js`](../src/app.js) & [`src/server.js`](../src/server.js):**
   - Đăng ký `@fastify/under-pressure` **đầu tiên** trước multipart/rate-limit để xả tải sớm (`503` + `Retry-After`) trước khi cấp phát RAM đọc ảnh.
   - Tích hợp `@fastify/helmet` (CSP tương thích Web Worker & WASM), `@fastify/cors`, `@fastify/rate-limit`, `@fastify/multipart`, `@fastify/swagger` + `@fastify/swagger-ui` (`/docs`), và phục vụ tĩnh `/` cùng `/vendor/zxing/` (offline WASM cho trình duyệt).
   - Hỗ trợ tải `.env` bằng API gốc `process.loadEnvFile` của Node.js và Graceful Shutdown (`SIGINT`/`SIGTERM`).
2. **[`src/services/ssrf-fetch.js`](../src/services/ssrf-fetch.js) & [`src/services/auth.js`](../src/services/auth.js):**
   - Kiểm tra magic bytes qua `file-type`, chặn SSRF ở tầng DNS `lookup` của `undici.Agent` kết hợp `ipaddr.js` (chặn IPv4 nội bộ, link-local `169.254.169.254`, IPv6 loopback và `::ffff:127.0.0.1`, chặn redirect).
   - Xác thực `X-API-Key` / `Bearer` an toàn bằng SHA-256 + `crypto.timingSafeEqual` (tự động mở ở chế độ local nếu `API_KEYS` trống).
3. **[`src/routes/qr-decode.js`](../src/routes/qr-decode.js), [`src/routes/qr-generate.js`](../src/routes/qr-generate.js), [`src/routes/system.js`](../src/routes/system.js):**
   - Đầy đủ `/v1/qr/decode`, `/v1/qr/decode/batch`, `GET/POST /v1/qr/generate` (hỗ trợ `ETag` & `304`), `/v1/qr/generate/batch`, `/healthz`, `/readyz`, `/metrics` (Prometheus), `/v1/stats`.

### C. Giao diện Web Hybrid Client-First (Agent 5 — Web Frontend Engineer)
1. **[`public/qr-client-worker.js`](../public/qr-client-worker.js):** Web Worker thuần (100% offline), ưu tiên `BarcodeDetector` gốc của trình duyệt rồi tự chuyển sang `/vendor/zxing/iife/reader/index.js` + `/vendor/zxing/reader/zxing_reader.wasm`.
2. **[`public/index.html`](../public/index.html), [`public/styles.css`](../public/styles.css), [`public/app.js`](../public/app.js):**
   - 5 tab tiếng Việt trực quan: **Quét Camera Hybrid (5 FPS, chuẩn iOS Safari)**, **Quét Ảnh/URL (tự chuyển Server khi trình duyệt không đọc được)**, **Quét Hàng Loạt (xuất JSON/CSV)**, **Tạo Mã QR (chèn logo, tải PNG/SVG)**, và **Giám sát Server trực tiếp**.
   - 100% chống XSS (render toàn bộ nội dung mã QR qua `textContent`).

---

## 2. Kết quả Kiểm tra Thông tuyến (Integration Smoke Test)
Chạy trực tiếp trên **Node.js v26.13.1 (Windows x64)**:
- `GET /healthz`: `200 OK`
- `GET /readyz`: `200 OK`
- `GET /v1/stats`: `200 OK`
- `GET /`: `200 OK` (Web Studio UI)
- `GET /vendor/zxing/reader/zxing_reader.wasm`: `200 OK` (`946,307 bytes` phục vụ offline)
- `GET /docs/json`: `200 OK` (OpenAPI spec hợp lệ)
- `GET /v1/qr/generate?data=HelloQR&format=png`: `200 OK` (`1,532 bytes`)
- `POST /v1/qr/decode` (round-trip ảnh vừa tạo): `200 OK` $\rightarrow$ `["HelloQR"]`
