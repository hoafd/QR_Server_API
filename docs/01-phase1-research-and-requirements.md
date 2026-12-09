# Giai đoạn 1: Báo cáo Khảo sát Tính năng, Chống Nghẽn & Tương thích Hệ thống

**Người phụ trách:** Quản lý tổng điều phối 2 Agent chuyên trách:
- **Product & Performance Architect** (Khảo sát sản phẩm & kiến trúc chống nghẽn)
- **Package & Compatibility Verifier** (Kiểm định gói npm & tương thích Windows / Node.js v26)

---

## 1. Danh sách Tính năng Bắt buộc của một QR API Server Chuẩn Production

### A. Nhóm API Giải mã QR (Decoding)
1. **`POST /v1/qr/decode` (Đa phương thức đầu vào):**
   - `multipart/form-data`: Upload file ảnh trực tiếp dạng streaming.
   - `application/json`: Truyền ảnh dạng `base64` / `dataUri` hoặc `url` (ảnh từ xa).
   - Raw binary (`image/png`, `image/jpeg`, `image/webp`, ...).
2. **`POST /v1/qr/decode/batch`:** Quét hàng loạt nhiều ảnh trong 1 request (giới hạn 10–20 ảnh/lần để giữ độ trễ thấp, trả kết quả chi tiết từng mục kể cả khi một vài ảnh lỗi).
3. **Đầu ra giàu ngữ cảnh:**
   - Văn bản giải mã (`text`), byte gốc (`rawBase64`), chuẩn mã (`format`), mức sửa lỗi (`eccLevel`), tọa độ 4 góc (`position`), tầng giải mã đã thành công (`stage`), thời gian xử lý (`durationMs`).
   - **Tự động phân tích dữ liệu có cấu trúc (Structured Payload Parser):** Nhận diện tự động URL, Wi-Fi (`WIFI:T:...`), vCard danh bạ, tọa độ Geo, Email, Số điện thoại, và mã **VietQR / EMVCo** (chuyển khoản ngân hàng).
   - Hỗ trợ `multi: true` để đọc nhiều mã QR trong cùng một bức ảnh.
4. **Mã lỗi HTTP rõ ràng:** `422` khi không tìm thấy mã QR (không trả `500`), `413` khi file vượt dung lượng, `415` khi sai định dạng magic-byte, `429` khi vượt rate limit, `503` khi hàng đợi quá tải.

### B. Nhóm API Tạo mã QR (Generation)
1. **`POST /v1/qr/generate` & `GET /v1/qr/generate`:**
   - Xuất định dạng `png`, `svg`, `webp`, hoặc JSON `dataUrl`.
   - Tùy chỉnh: kích thước (`64–2048 px`), lề trắng (`margin`), mức sửa lỗi (`L/M/Q/H`), màu sắc (`fgColor`, `bgColor`), chèn **Logo ở giữa** (tự động ép `ecc = 'H'` và giới hạn kích thước logo $\le 22\%$ để đảm bảo vẫn quét được).
   - Hỗ trợ trình dựng sẵn cho `text`, `url`, `wifi`, `vcard`.
2. **`POST /v1/qr/generate/batch`:** Tạo hàng loạt tối đa 50 mã QR trong một lượt.

### C. Quản trị, Tài liệu & Giám sát
- **OpenAPI 3.1 + Swagger UI (`/docs`):** Tự động sinh tài liệu tương tác để test trực tiếp không cần biết code.
- **Xác thực & Giới hạn truy cập:** Tùy chọn `X-API-Key` (so sánh an toàn bằng `crypto.timingSafeEqual`) + Rate Limiting theo IP/API Key (`@fastify/rate-limit`).
- **Giám sát sức khỏe:** `/healthz` (liveness), `/readyz` (readiness qua `@fastify/under-pressure`), `/metrics` (Prometheus metrics), và `/v1/stats` (trạng thái Worker Pool thời gian thực cho Dashboard).

---

## 2. Kiến trúc Chống Nghẽn Server & Bảo mật

| Rủi ro thường gặp | Giải pháp áp dụng | Thông số chuẩn |
| :--- | :--- | :--- |
| **Nghẽn Event Loop do xử lý ảnh/WASM** | Đẩy 100% `sharp` + WASM sang **Piscina Worker Pool** (`worker_threads`) | `maxThreads = max(1, min(4, cores - 1))`, chừa 1 lõi cho HTTP I/O |
| **Xung đột luồng (Thread Thrashing) của `sharp`** | Ép `sharp.concurrency(1)` & `sharp.cache(false)` trong mỗi worker | Tránh $N \times N$ luồng libvips gây spike CPU & tràn RAM |
| **Tràn RAM khi traffic tăng đột biến** | Đăng ký `@fastify/under-pressure` **đầu tiên** + giới hạn `maxQueue` của Piscina | `maxEventLoopDelay: 500ms`, `maxQueue: maxThreads * 4`, trả `503` + `Retry-After` sớm trước khi đọc body |
| **Chậm vì copy bộ nhớ giữa Main & Worker** | Zero-copy `transferList` với `ArrayBuffer` độc lập (slice từ Node Buffer) | Tránh structured-clone ảnh nhiều MB |
| **Tác vụ treo vô hạn trên ảnh lỗi** | `AbortSignal.timeout(8000)` cho mọi tác vụ worker | Ngắt tác vụ treo sau 8 giây |
| **Lặp lại tính toán cho ảnh trùng nhau** | **SHA-256 LRU Cache** + **Single-Flight Deduplication** | Cache kết quả giải mã (30 phút) & ảnh QR tạo ra (1 giờ + `ETag`) |
| **Bom giải nén ảnh (Decompression Bomb)** | Khóa pixel đầu vào và số trang trong `sharp` | `limitInputPixels: 16_777_216` (16 MP), `pages: 1`, `failOn: 'error'` |
| **Tấn công SSRF qua tính năng quét URL** | `undici.Agent` tùy biến `lookup` kết hợp **`ipaddr.js`** | Chặn tuyệt đối IP nội bộ (`127.0.0.1`, `10.x`, `192.168.x`, `169.254.169.254`, IPv6-mapped), chặn redirect hoặc kiểm tra từng hop, kiểm tra magic bytes qua `file-type` |
| **Tải nặng từ Webcam trình duyệt** | **Chiến lược Hybrid Client-First** trên Web | Trình duyệt quét trước bằng `BarcodeDetector` / `zxing-wasm` (Web Worker, 5 FPS) $\rightarrow$ giảm 85–95% tải cho server; chỉ gửi lên API khi ảnh khó |

---

## 3. Kết quả Kiểm định Tương thích trên Windows x64 & Node.js v26.13.1

1. **`fastify` v5 + `@fastify/multipart` v10 + `@fastify/under-pressure` + `@fastify/swagger`:** Thuần JS, tương thích đầy đủ Node 20/22/24/26, nhanh hơn Express 2–3×.
2. **`sharp` v0.34+:** Dùng Node-API v9 với binary biên dịch sẵn (`@img/sharp-win32-x64`), **không cần biên dịch C++** trên Windows. Thay thế hoàn toàn `node-canvas`.
3. **`piscina` v5:** Thuần JS trên `worker_threads`, không cần native addon.
4. **`zxing-wasm` v3 (Apache-2.0):**
   - Hỗ trợ đọc trực tiếp Buffer PNG/JPEG hoặc `{ data: Uint8ClampedArray, width, height }` từ `sharp`.
   - **Lưu ý bắt buộc:** Phải gọi `prepareZXingModule({ overrides: { wasmBinary } })` bằng file `.wasm` local từ `node_modules` trong mỗi worker để chạy **100% offline** không gọi CDN jsDelivr, và bật `textMode: "Plain"`.
5. **`@undecaf/zbar-wasm` v0.11 (LGPL-2.1, ~330 KB):** Chạy mượt trên Node.js qua `scanGrayBuffer` (ảnh xám 1 byte/pixel từ `sharp`), bổ sung cực tốt cho `zxing-wasm` ở ảnh mờ/tương phản thấp.
6. **`qr-scanner-wechat` (Apache-2.0 / MIT):** Hỗ trợ chạy trên Node.js bằng buffer RGBA từ `sharp` (tích hợp OpenCV + WeChat CNN `detect` + `sr`), chỉ kích hoạt ở tầng cuối cùng (lazy-load) cho ảnh siêu khó để tiết kiệm RAM.
7. **Không dùng `qrdet` / `YOLOv8` weights mặc định** để tránh vướng giấy phép **AGPL-3.0** của Ultralytics và tránh phụ thuộc Python.
