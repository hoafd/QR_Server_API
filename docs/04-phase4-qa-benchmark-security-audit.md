# Giai đoạn 4: Báo cáo Kiểm thử Tự động, Stress Test & Kiểm toán Bảo mật

**Người phụ trách:** Agent **QA, Load Test & Security Auditor** dưới sự nghiệm thu của Quản lý tổng.  
**Môi trường kiểm thử:** Windows x64 • Node.js v26.13.1 • 4 Piscina Worker Threads.

---

## 1. Kết quả Kiểm thử Tự động (`npm test`)

Bộ test [`test/unit-and-api.test.js`](../test/unit-and-api.test.js) gồm **34 test case trên 7 nhóm chức năng**:

- **Tổng kết:** **34 / 34 ĐẠT (100%)** — `0 thất bại`, `0 bỏ qua` (~7.37 giây).

| Nhóm kiểm thử | Phạm vi đã xác minh | Trạng thái |
| :--- | :--- | :---: |
| **1. Payload Parser & Builder** | `url`, `wifi` (kể cả ký tự escape), `vcard`, `email` (`mailto:`/`MATMSG:`), `phone`, `geo`, `vietqr` (EMVCo TLV + BIN + số tiền + nội dung), `text` | PASS |
| **2. System & Offline Static** | `/healthz`, `/readyz`, `/v1/stats`, `/metrics` (đủ 12 metric `qr_*`), `/`, `/docs/json`, `/vendor/zxing/reader/zxing_reader.wasm` (đúng magic bytes `\0asm`) | PASS |
| **3. QR Generator** | `GET/POST /v1/qr/generate` (`png`, `svg`, `webp`, `dataUrl`), `ETag` + `304 Not Modified`, `X-Cache: HIT`, `wifi`/`vcard`, chèn `logoBase64` (tự nâng ECC `H` và quét ngược thành công), dữ liệu rỗng/quá dài $\rightarrow$ `400`, `/generate/batch` | PASS |
| **4. Giải mã QR Khó (Real-World)** | Raw binary, Multipart, Base64/DataURI; QR chuẩn (Stage 1), **xoay 45°**, **đảo màu trắng-trên-đen** (Stage 2), **mất viền trắng (`margin: 0`)**, **làm mờ (`blur 1.5`)**, **QR nhỏ 72×72 ở góc ảnh 1800×1800** (Stage 4 `sahi-zxing`), **đa mã `multi=true`**, ảnh trắng $\rightarrow$ `422 NO_QR_FOUND`, file text giả `.png` $\rightarrow$ `415` | PASS |
| **5. Batch Decode** | Gửi hỗn hợp ảnh hợp lệ + ảnh trắng + file giả $\rightarrow$ trả `200` với kết quả chi tiết từng ảnh (`422`/`415` cục bộ, không làm chết cả batch); vượt `maxBatchDecode` $\rightarrow$ `400` | PASS |
| **6. Bảo mật Chống SSRF** | Chặn 100% (`403 SSRF_BLOCKED`): `127.0.0.1`, AWS/Cloud metadata `169.254.169.254`, IPv4-mapped IPv6 `[::ffff:127.0.0.1]`, `file:///etc/passwd`, URL chứa `user:pass@`, cổng lạ `:8080`, kể cả trên tham số `logoUrl` của `/generate` | PASS |
| **7. Xác thực API Key** | Bật `apiKeys`: thiếu key $\rightarrow$ `401`, sai key $\rightarrow$ `401`, đúng `X-API-Key` hoặc `Bearer` $\rightarrow$ `200`, riêng `/healthz` vẫn luôn mở `200` | PASS |

---

## 2. Kết quả Stress Test & Đo Nghẽn Server (`npm run benchmark`)

Chạy trực tiếp trên HTTP Server thật qua `undici.Pool` ([`test/load-benchmark.js`](../test/load-benchmark.js)), đồng thời đo độ trễ Main Thread Event Loop (`monitorEventLoopDelay`) và ping `/healthz` mỗi 50 ms trong lúc server xử lý tải ảnh đồng thời:

| Kịch bản tải | Tải đồng thời | Tỷ lệ thành công | Thông lượng | Độ trễ p50 / p95 | Event Loop Lag (p95 / max) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **1. Giải mã ảnh mới (Cold Unique, 60 PNG)** | 16 concurrent | **60/60 (100%)** | **160.81 req/s** | 64.96 ms / 117.38 ms | **16.06 ms / 25.15 ms** |
| **2. Giải mã ảnh trùng (Hot Cache + Single-Flight, 200 req)** | 25 concurrent | **200/200 (100%)** | **948.21 req/s** | 23.86 ms / 37.24 ms | **14.58 ms / 24.30 ms** |
| **3. Tạo mã QR mới (40 PNG)** | 12 concurrent | **40/40 (100%)** | **160.01 req/s** | 50.86 ms / 133.18 ms | **17.69 ms / 20.00 ms** |

### Kiểm chứng chống nghẽn & ổn định bộ nhớ
- **Độ nhạy `/healthz` ngay trong lúc server chạy 16 luồng giải mã đồng thời:** `8/8 OK`, trung vị **`1.62 ms`**, tối đa **`44.21 ms`** (đạt mục tiêu `< 50 ms`) $\rightarrow$ **Main Thread hoàn toàn không bị nghẽn Event Loop**.
- **Tỷ lệ Cache / Single-Flight Hit ở kịch bản 2:** **`199 / 200 (99.5%)`** — chỉ tính toán đúng 1 lần duy nhất cho 200 request đồng thời!
- **Bộ nhớ RAM (RSS):** Tăng từ `135.74 MB` lên ổn định ở **`223.75 MB`** trên 4 Worker Thread (không rò rỉ bộ nhớ, đóng sạch sẽ khi tắt server).

---

## 3. Các Lỗi Thực tế đã Phát hiện & Khắc phục trong Quá trình Audit

1. **Lỗi xả tải giả (`503`) ở lần gọi đầu tiên (Cold-start ELU spike):**
   - *Nguyên nhân:* Ban đầu Piscina khởi tạo Worker Thread lười (*lazy*) ngay tại request `/v1/qr/*` đầu tiên, làm `eventLoopUtilization` vọt trên `0.92` trong cửa sổ 500ms đầu của `@fastify/under-pressure`.
   - *Khắc phục:* Bổ sung `warmupPool()` chạy trước khi đăng ký `@fastify/under-pressure` trong `src/app.js` và tinh chỉnh ngưỡng `maxEventLoopUtilization: 0.96`, `sampleIntervalMs: 1000`.
2. **Lỗi trả HTTP `500` thay vì `400` khi tạo QR với dữ liệu rỗng/thiếu trường:**
   - *Nguyên nhân:* `buildQrPayload()` ném `Error` thường không gắn `statusCode`.
   - *Khắc phục:* Bọc `try/catch` trong `src/routes/qr-generate.js`, chuyển về `400 BadRequestError` (`EMPTY_PAYLOAD` / `INVALID_PAYLOAD`).
3. **Bổ sung header quan sát & đồng bộ giới hạn:**
   - Thêm `X-Cache` và `X-Process-Time-Ms` cho `/v1/qr/decode`.
   - Đồng bộ giới hạn `margin` tối đa về `16` giữa route validation và worker, đồng thời bù trừ chính xác 24px viền padding cho tọa độ bounding box ở tầng SAHI.
