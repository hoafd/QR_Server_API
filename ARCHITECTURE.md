# ARCHITECTURE — QR Server Studio (`QR_Server_API`)

Tài liệu kiến trúc tổng thể của hệ thống **QR Server Studio** — máy chủ API giải mã & tạo mã QR hiệu năng cao, thiết kế chống nghẽn Event Loop trên Node.js (Fastify v5 + Piscina Worker Pool + Sharp + ZXing-WASM + ZBar-WASM + WeChat CNN/SR) kết hợp giao diện Web **Hybrid Client-First**.

---

## 1. Tổng quan Kiến trúc Hệ thống

Hệ thống tuân theo mô hình **tách biệt hoàn toàn luồng I/O và luồng tính toán nặng (CPU/WASM)**, đồng thời đẩy phần lớn thao tác quét đơn giản xuống trình duyệt người dùng để tiết kiệm tối đa tài nguyên máy chủ.

```mermaid
flowchart LR
    subgraph Client["Web Client (Browser — Hybrid Client-First)"]
        UI["Web Studio UI (/public)"]
        WW["Web Worker (/qr-client-worker.js)\nBarcodeDetector + Offline ZXing-WASM"]
        UI --> WW
    end

    subgraph Edge["Fastify v5 Main Thread (Pure Non-Blocking I/O)"]
        UP["1. @fastify/under-pressure\n(503 Load Shedding: ELU/Delay/RSS/Queue)"]
        SEC["2. Helmet (CSP) + CORS + Rate Limit + API Key"]
        IO["3. Multipart Stream / Raw Binary / SSRF-Safe Fetch"]
        CACHE["4. SHA-256 LRU Cache + Single-Flight Map"]
        UP --> SEC --> IO --> CACHE
    end

    subgraph Pool["Piscina Worker Pool (N-1 Cores, maxQueue = N*6)"]
        W["qr-worker.js\nsharp.concurrency(1) • sharp.cache(false)"]
        S1["Stage 1: Fast ZXing-WASM\n(<=1000px, ~5-15ms)"]
        S2["Stage 2: Enhanced Sharp + ZXing\n(Quiet Zone 30px, LocalAverage, Invert/Rotate)"]
        S3["Stage 3: ZBar-WASM Grayscale\n(1-byte gray buffer)"]
        S4["Stage 4: Hard Fallback\n(WeChat CNN+SR & SAHI 2x2 Tiling)"]
        GEN["QR Generator\n(qrcode + sharp logo + ECC H)"]
        W --> S1
        S1 -->|Miss| S2
        S2 -->|Miss| S3
        S3 -->|Miss| S4
        W --> GEN
    end

    WW -->|"Chỉ gửi Server khi ảnh khó / Upload / Batch / URL"| UP
    CACHE -->|"Cache Miss (Zero-copy ArrayBuffer)"| W
```

---

## 2. Nguyên lý Chống Nghẽn Server (Anti-Bottleneck Design)

| Cơ chế | File thực thi | Tác dụng thực tế |
| :--- | :--- | :--- |
| **Warmup Worker Pool trước khi nhận tải** | [`src/services/qr-pool.js`](src/services/qr-pool.js), [`src/app.js`](src/app.js) | Khởi tạo sẵn các Worker Thread và biên dịch trước `zxing_reader.wasm` lúc boot server để tránh vọt CPU/ELU gây `503` giả ở request đầu tiên. |
| **Xả tải sớm (`@fastify/under-pressure`)** | [`src/app.js`](src/app.js) | Đăng ký **đầu tiên** trước `@fastify/multipart` và route; tự trả `HTTP 503` + `Retry-After` trước khi cấp phát RAM đọc ảnh nếu Event Loop / RAM / Queue chạm ngưỡng. |
| **Chống xung đột luồng `sharp`** | [`src/workers/qr-worker.js`](src/workers/qr-worker.js) | Ép `sharp.concurrency(1)` và `sharp.cache(false)` trong mỗi Piscina worker, ngăn $N \times N$ luồng libvips tranh chấp CPU và phình bộ nhớ. |
| **Zero-Copy Buffer Transfer** | [`src/services/qr-pool.js`](src/services/qr-pool.js), [`src/workers/qr-worker.js`](src/workers/qr-worker.js) | Cắt `ArrayBuffer` độc lập và truyền qua `transferList` / `Piscina.move`, tránh structured-clone ảnh nhiều MB giữa Main Thread và Worker. |
| **Giới hạn hàng đợi & Timeout cứng** | [`src/services/qr-pool.js`](src/services/qr-pool.js) | Khóa `maxQueue` (mặc định `maxThreads * 6`) + `AbortSignal.timeout(10000)` để ảnh bệnh lý không bao giờ treo worker vô hạn. |
| **SHA-256 LRU Cache + Single-Flight** | [`src/services/qr-pool.js`](src/services/qr-pool.js) | Cache kết quả giải mã (30 phút) và ảnh QR tạo ra (1 giờ + `ETag`/`304`); gộp các request giống hệt nhau đến cùng lúc thành **1 lần tính toán duy nhất**. |
| **Hybrid Client-First trên Web** | [`public/qr-client-worker.js`](public/qr-client-worker.js), [`public/app.js`](public/app.js) | Trình duyệt tự quét camera (5 FPS ROI) và ảnh dễ bằng `BarcodeDetector` hoặc `/vendor/zxing/` offline, giảm **85–95%** tải CPU cho server. |

---

## 3. Chuỗi Giải mã Đa tầng (4-Stage Cascade Pipeline)

Cài đặt tại [`src/workers/cascade-decoder.js`](src/workers/cascade-decoder.js), đi từ rẻ nhất đến mạnh nhất và **thoát sớm (Early Exit)** ngay khi tìm thấy mã:

1. **Stage 1 — `fast-zxing` (~5–15 ms):** Xoay EXIF tự động, thu nhỏ về $\le 1000\text{px}$, giải mã nhanh bằng `zxing-wasm/reader` (nạp file `.wasm` local 100% offline). Xử lý ~75–85% ảnh thường.
2. **Stage 2 — `enhanced-zxing` (~25–60 ms):** Thêm viền trắng *Quiet Zone* 30px (và thử thêm viền tối cho QR đảo màu), chuyển ảnh xám + chuẩn hóa tương phản (`normalize`) + làm nét (`sharpen`), phóng 2× cho ảnh nhỏ $< 300\text{px}$, bật `LocalAverage`, `tryHarder`, `tryRotate`, `tryInvert`, `tryDenoise`.
3. **Stage 3 — `zbar-gray` (~20–45 ms):** Chạy `@undecaf/zbar-wasm` (`scanGrayBuffer`) trên mảng xám 1 byte/pixel — bổ sung mạnh ở ảnh mờ nhẹ và tương phản thấp.
4. **Stage 4 — `hard-fallback` (tùy chọn `enableHardFallback`):**
   - **WeChat CNN + Super-Resolution (`qr-scanner-wechat`):** Lazy-load chỉ khi cần, xử lý mã QR bị mờ, cong, nhiễu hoặc chụp xa.
   - **SAHI 2×2 Overlapping Tiling (20% overlap):** Chỉ chạy khi ảnh lớn ($\ge 1200\text{px}$) để phát hiện mã QR siêu nhỏ nằm ở góc hóa đơn/tài liệu.

---

## 4. Kiến trúc Bảo mật Đa lớp

1. **Chống SSRF khi quét URL / Logo từ xa ([`src/services/ssrf-fetch.js`](src/services/ssrf-fetch.js)):**
   - Dùng `undici.Agent` tùy biến `connect.lookup` kết hợp `ipaddr.js` (`ipaddr.process(ip).range() === 'unicast'`) kiểm tra mọi IP sau khi phân giải DNS (chống DNS rebinding, chặn `127.0.0.1`, `10.x`, `192.168.x`, `169.254.169.254`, IPv6 loopback và `::ffff:127.0.0.1`).
   - Chỉ cho phép `http`/`https` cổng `80`/`443`, chặn URL chứa `user:pass@`, tắt tự động redirect (`maxRedirections: 0`), giới hạn dung lượng stream tối đa `MAX_FILE_SIZE_MB` (10 MB).
2. **Chống Bom giải nén ảnh (Decompression Bomb) & Giả mạo định dạng:**
   - Kiểm tra **magic bytes** thực tế qua `file-type` (chỉ nhận `png, jpg, webp, gif, tiff, bmp, avif`).
   - Mọi lệnh `sharp(...)` đều khóa `limitInputPixels: 16_777_216` (16 MP), `pages: 1`, `failOn: 'error'`.
3. **Xác thực, Rate Limit & Chống XSS:**
   - Xác thực tùy chọn `X-API-Key` / `Authorization: Bearer` bằng SHA-256 + `crypto.timingSafeEqual` ([`src/services/auth.js`](src/services/auth.js)).
   - Rate Limit theo API Key/IP qua `@fastify/rate-limit`; bảo vệ header qua `@fastify/helmet`.
   - Giao diện Web render toàn bộ dữ liệu giải mã qua `textContent`, ngăn chặn hoàn toàn XSS từ mã QR độc hại.

---

## 5. Cấu trúc Thư mục Mã nguồn

```text
QR-Server/
├── ARCHITECTURE.md            # Tài liệu kiến trúc tổng thể (file này)
├── README.md                  # Hướng dẫn nhanh cho người dùng
├── start.bat                  # Script khởi chạy 1-click trên Windows (Host mode)
├── Dockerfile                 # Image production node:22-slim (non-root)
├── docker-compose.yml         # Triển khai Docker 1 lệnh
├── .env.example               # Mẫu biến môi trường
├── package.json               # Quản lý dependencies & scripts (ESM)
├── docs/                      # Báo cáo chi tiết 5 giai đoạn phát triển
│   ├── 01-phase1-research-and-requirements.md
│   ├── 02-phase2-system-architecture.md
│   ├── 03-phase3-implementation-report.md
│   ├── 04-phase4-qa-benchmark-security-audit.md
│   └── 05-phase5-deployment-and-user-guide.md
├── public/                    # Giao diện Web Hybrid Client-First (100% Offline)
│   ├── index.html
│   ├── styles.css
│   ├── app.js
│   └── qr-client-worker.js
├── src/
│   ├── config.js              # Cấu hình tập trung từ biến môi trường
│   ├── server.js              # Entrypoint + native .env loader + Graceful Shutdown
│   ├── app.js                 # Fastify v5 App Factory + thứ tự đăng ký plugin
│   ├── routes/
│   │   ├── qr-decode.js       # POST /v1/qr/decode & /v1/qr/decode/batch
│   │   ├── qr-generate.js     # GET/POST /v1/qr/generate & /v1/qr/generate/batch
│   │   └── system.js          # GET /healthz, /readyz, /metrics, /v1/stats
│   ├── services/
│   │   ├── qr-pool.js         # Piscina Pool + LRU Cache + Single-Flight + 503 Guard
│   │   ├── payload-parser.js  # Parser/Builder: URL, Wi-Fi, vCard, VietQR, Geo, Email, Tel
│   │   ├── ssrf-fetch.js      # Undici DNS-pinning SSRF fetcher + file-type validator
│   │   └── auth.js            # timingSafeEqual API Key + Rate-limit key extractor
│   └── workers/
│       ├── qr-worker.js       # Entrypoint Worker Thread (sharp.concurrency=1)
│       ├── cascade-decoder.js # Chuỗi giải mã 4 tầng (ZXing -> Sharp -> ZBar -> WeChat/SAHI)
│       └── qr-generator.js    # Sinh PNG/SVG/WebP + chèn logo tự nâng ECC H
└── test/
    ├── unit-and-api.test.js   # 34 bài kiểm thử tự động (Unit, API, Hard QR, SSRF, Auth)
    └── load-benchmark.js      # Stress test đo req/s, Event Loop lag & RAM
```

---

## 6. Bề mặt API (API Surface)

| Method & Endpoint | Chức năng | Mã trạng thái chính |
| :--- | :--- | :--- |
| `POST /v1/qr/decode` | Giải mã 1 ảnh (Multipart, Raw `image/*`, JSON `base64`/`dataUri`/`url`) | `200`, `403`, `413`, `415`, `422`, `503` |
| `POST /v1/qr/decode/batch` | Giải mã hàng loạt (tối đa 15 ảnh, trả kết quả từng mục độc lập) | `200`, `400`, `503` |
| `GET /v1/qr/generate` | Tạo QR nhanh qua query string (`png`/`svg`/`webp`/`dataUrl`), hỗ trợ `ETag` | `200`, `304`, `400` |
| `POST /v1/qr/generate` | Tạo QR nâng cao (JSON hoặc Multipart kèm Logo, Wi-Fi, vCard...) | `200`, `304`, `400`, `403`, `413` |
| `POST /v1/qr/generate/batch` | Tạo hàng loạt tối đa 50 mã QR | `200`, `400` |
| `GET /healthz` / `GET /readyz` | Liveness & Readiness probe (`@fastify/under-pressure`) | `200`, `503` |
| `GET /v1/stats` / `GET /metrics` | Telemetry JSON cho Dashboard & Prometheus metrics | `200` |
| `GET /docs` / `GET /` | Swagger UI tương tác & Web Studio | `200` |

---

## 7. Khả năng Chạy Song song (Môi trường Ngoài & Docker)

Dự án được thiết kế **độc lập môi trường (Environment-Agnostic)**:
- **Chạy trực tiếp trên máy thật (Host Windows/Linux/macOS):** Dùng binary biên dịch sẵn (Node-API v9 cho `sharp`, WASM cho `zxing-wasm`/`zbar-wasm`/`qr-scanner-wechat`), không cần Python, không cần build C++. Chạy bằng `start.bat` hoặc `npm start`.
- **Chạy trong Docker (`Dockerfile` + `docker-compose.yml`):** Đóng gói trên `node:22-slim`, chạy dưới user không có quyền root (`USER node`), tự cài bản native Linux tương ứng trong image và tách biệt hoàn toàn với `node_modules` ngoài máy thật.
- Có thể chuyển đổi qua lại giữa 2 chế độ bất kỳ lúc nào (hoặc chạy đồng thời bằng cách đặt 2 cổng `PORT` khác nhau, ví dụ máy ngoài `3717` và Docker `3718`).

---

## 8. Chỉ số Hiệu năng Kiểm chứng Thực tế

Đo trên Windows x64, Node.js v26.13.1, 4 Piscina Worker Threads (`npm run benchmark`):
- **Cold Unique Decode (16 concurrent):** `160.81 req/s` • `100% OK` • Event Loop lag p95 = `16.06 ms` • `/healthz` p50 = `1.62 ms`.
- **Hot Cached / Single-Flight (25 concurrent):** `948.21 req/s` • `99.5% Cache Hit` • Latency p50 = `23.86 ms`.
- **QR Generation (12 concurrent):** `160.01 req/s` • `100% OK` • RSS ổn định ~`224 MB`.
