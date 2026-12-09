# Giai đoạn 2: Thiết kế Kiến trúc Hệ thống & Phân công Agent

**Trạng thái:** Đã chốt bởi Quản lý tổng — làm hợp đồng chuẩn cho đội lập trình Giai đoạn 3.

---

## 1. Sơ đồ Kiến trúc Tổng thể

```mermaid
flowchart LR
    subgraph Client["Web Client (Hybrid Client-First)"]
        UI["Dashboard & Scanner UI (/public)"]
        WW["Web Worker (BarcodeDetector + Local zxing-wasm)"]
        UI --> WW
    end

    subgraph Server["Fastify v5 API Server (Main Thread - Pure I/O)"]
        UP["@fastify/under-pressure (503 Load Shedding)"]
        RL["Rate Limit + Auth + Helmet + CORS"]
        CACHE["SHA-256 LRU Cache + Single-Flight"]
        SSRF["SSRF-Safe Fetcher (undici + ipaddr.js + file-type)"]
        UP --> RL --> CACHE
        RL --> SSRF --> CACHE
    end

    subgraph Pool["Piscina Worker Pool (N-1 CPU Cores, maxQueue = N*4)"]
        W["qr-worker.js (sharp.concurrency=1, cache=false)"]
        T1["Tier 1: Fast ZXing-WASM (~5-15ms)"]
        T2["Tier 2: Sharp Preprocess + ZXing LocalAverage/Invert/Rotate/QuietZone"]
        T3["Tier 3: ZBar-WASM Grayscale (~20-40ms)"]
        T4["Tier 4: Multi-Scale / SAHI 2x2 Tiling + Optional WeChat CNN/SR"]
        GEN["QR Generator (qrcode + sharp logo overlay)"]
        W --> T1
        T1 -->|Miss| T2
        T2 -->|Miss| T3
        T3 -->|Miss| T4
        W --> GEN
    end

    WW -->|"Ảnh khó / Upload / Batch / URL"| UP
    CACHE -->|"Cache Miss (Zero-copy ArrayBuffer)"| W
```

---

## 2. Cấu trúc Thư mục & Phân công Quyền sở hữu File (Không xung đột)

| Agent | Phạm vi file sở hữu | Trách nhiệm chính |
| :--- | :--- | :--- |
| **Quản lý tổng** | `package.json`, `src/config.js`, `.env.example`, `.gitignore`, `docs/*` | Chốt kiến trúc, quản lý dependencies, tích hợp và rà soát chất lượng |
| **Agent 3: Core QR Engine Engineer** | `src/workers/cascade-decoder.js`<br>`src/workers/qr-generator.js`<br>`src/workers/qr-worker.js`<br>`src/services/payload-parser.js`<br>`src/services/qr-pool.js` | Cài đặt chuỗi giải mã 4 tầng (ZXing $\rightarrow$ Sharp nâng cao $\rightarrow$ ZBar $\rightarrow$ SAHI/WeChat), bộ tạo QR có logo, phân tích payload (Wi-Fi, vCard, VietQR...), và trình quản lý Piscina Pool + LRU Cache + Single-Flight |
| **Agent 4: API Server & Anti-Bottleneck Engineer** | `src/services/ssrf-fetch.js`<br>`src/services/auth.js`<br>`src/routes/qr-decode.js`<br>`src/routes/qr-generate.js`<br>`src/routes/system.js`<br>`src/app.js`<br>`src/server.js` | Xây dựng Fastify v5 app, `@fastify/under-pressure` (đăng ký đầu tiên), multipart streaming, SSRF fetcher, Swagger UI `/docs`, Prometheus `/metrics`, `/v1/stats`, phục vụ static `/` và `/vendor/zxing/`, Graceful Shutdown |
| **Agent 5: Web Frontend & Hybrid Client Engineer** | `public/index.html`<br>`public/styles.css`<br>`public/app.js`<br>`public/qr-client-worker.js` | Xây dựng giao diện tiếng Việt trực quan cho người không biết code: Quét Camera Hybrid (Client trước, tự fallback Server), Upload ảnh, Quét hàng loạt, Tạo mã QR + tải PNG/SVG, Dashboard giám sát Worker Pool & RAM/EventLoop trực tiếp |
| **Agent 6: QA, Load Test & Security Auditor** | `test/unit-and-api.test.js`<br>`test/load-benchmark.js` | Viết test tự động toàn diện (QR thường, xoay, đảo màu, mất viền, mờ, batch, SSRF, bom ảnh), chạy stress test đồng thời kiểm tra nghẽn Event Loop & rò rỉ bộ nhớ |

---

## 3. Hợp đồng Giao tiếp (Interface Contracts)

### A. `src/services/qr-pool.js` (Export cho API Routes)
- `decodeImageBuffer(buffer, options)`:
  - `options`: `{ multi?: boolean, enableHardFallback?: boolean, parsePayload?: boolean }`
  - Tự tính SHA-256 cache key + Single-Flight deduplication.
  - Kiểm tra `queueSize >= maxQueue` $\rightarrow$ ném `QueueOverloadedError` (HTTP `503`, `Retry-After: 5`).
  - Trả về: `{ codes: Array<{ text, rawBase64, format, eccLevel, position, parsed }>, engine, stage, durationMs, cached, imageMeta: { width, height } }`.
- `generateQr(options)`:
  - `options`: `{ data, type?, payload?, format?: 'png'|'svg'|'webp'|'dataUrl', size?: number, margin?: number, ecc?: 'L'|'M'|'Q'|'H', fgColor?: string, bgColor?: string, logoBuffer?: Buffer }`
  - Trả về: `{ buffer: Buffer, contentType: string, etag: string, cached: boolean, durationMs: number, dataUrl?: string }`.
- `getPoolStats()`: Trả về `{ threads, queueSize, maxQueue, completed, runTimeMeanMs, waitTimeMeanMs, decodeCacheSize, generateCacheSize, cacheHits, cacheMisses }`.
- `isQueueAvailable()`: Trả về `boolean` cho `@fastify/under-pressure`.
- `closePool()`: Đóng sạch Piscina pool khi shutdown.

### B. Danh sách Endpoint HTTP (`/v1`)
- `POST /v1/qr/decode` — Multipart file (`file`) hoặc JSON `{ base64?, dataUri?, url?, multi?, enableHardFallback? }` hoặc raw binary `image/*`.
- `POST /v1/qr/decode/batch` — Multipart nhiều file (tối đa `MAX_BATCH_DECODE=15`) hoặc JSON `{ items: [{ id?, base64?, url? }], multi? }`.
- `POST /v1/qr/generate` & `GET /v1/qr/generate` — Tạo mã QR (`png`, `svg`, `webp`, `dataUrl`), hỗ trợ `type` (`text`, `url`, `wifi`, `vcard`, `email`, `phone`, `geo`) và chèn logo.
- `POST /v1/qr/generate/batch` — Tạo tối đa `MAX_BATCH_GENERATE=50` mã QR (trả danh sách `dataUrl` hoặc `svg`).
- `GET /healthz` — Liveness probe (`200 OK`).
- `GET /readyz` — Readiness probe từ `@fastify/under-pressure` (`200` hoặc `503`).
- `GET /metrics` — Prometheus metrics.
- `GET /v1/stats` — JSON thống kê trực tiếp (Pool, Cache, Event Loop, Memory, Uptime) cho Web Dashboard.
- `GET /docs` — Swagger UI tương tác.
- `GET /` — Giao diện Web Demo & Dashboard (`public/index.html`).
- `GET /vendor/zxing/*` — Phục vụ file `zxing-wasm/dist/reader/` nội bộ để Web Worker trên trình duyệt chạy **100% offline**.
