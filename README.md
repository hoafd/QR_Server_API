# QR Server Studio — Máy chủ API Quét & Tạo Mã QR Tốc độ Cao (Chống Nghẽn)

Giải pháp **QR API Server + Giao diện Web Hybrid Client-First** hoàn chỉnh trên **Node.js (Fastify v5 + Piscina Worker Pool + Sharp + ZXing-WASM + ZBar-WASM + WeChat CNN/SR)**, thiết kế để chạy mượt trên CPU thường, 100% offline không cần Python hay GPU, và có lớp bảo vệ chống nghẽn/chống tấn công đầy đủ.

---

## Khởi chạy nhanh (Không cần biết code)

- **Windows:** Nhấp đúp vào file **`start.bat`** $\rightarrow$ script tự động tạo `.env` nếu chưa có, cho phép bạn **nhập cổng (Port) tùy chọn** (nhấn `Enter` để dùng mặc định **`3717`**) và tự mở trình duyệt **`http://localhost:3717`**.
- **Truy cập từ Điện thoại / Tailscale / LAN:** Nhấp đúp **`check-network.bat`** để kiểm tra IP Tailscale, trạng thái server và tự động mở Windows Firewall cho cổng đang chạy (hoặc chạy `tailscale serve --bg 3717` để có link **HTTPS** mở được Camera trên điện thoại).
- **Terminal:**
  ```bash
  npm install
  npm start                    # Chạy cổng mặc định 3717 (tự tạo .env nếu chưa có)
  npm start -- --port 8080     # Hoặc chọn cổng tùy ý qua tham số --port / -p
  ```
- **Docker:**
  ```bash
  docker compose up -d --build                 # Mặc định cổng 3717
  PORT=8080 docker compose up -d --build       # Hoặc chọn cổng tùy ý
  ```

---

## Tính năng chính

1. **Giải mã QR đa tầng siêu bền bỉ (`POST /v1/qr/decode`, `POST /v1/qr/decode/batch`):**
   - Hỗ trợ upload file (multipart), raw binary (`image/*`), JSON `base64`/`dataUri`, và URL từ xa (có chống SSRF).
   - Chuỗi 4 tầng tự động leo thang: **Fast ZXing (~10ms)** $\rightarrow$ **Sharp tiền xử lý + Quiet Zone + LocalAverage/Invert/Rotate** $\rightarrow$ **ZBar Grayscale** $\rightarrow$ **WeChat CNN+SR & SAHI 2×2** cho ảnh mờ, nhỏ, xoay, mất viền trắng.
   - Tự động phân tích dữ liệu: **URL, Wi-Fi, vCard, VietQR (EMVCo), Email, Điện thoại, Geo**.
2. **Tạo mã QR tùy biến (`GET/POST /v1/qr/generate`, `POST /v1/qr/generate/batch`):**
   - Xuất `png`, `svg`, `webp`, `dataUrl`; tùy chỉnh kích thước, màu sắc, viền trắng, chèn logo ở giữa (tự động nâng sửa lỗi lên `ECC H`), hỗ trợ cache `ETag` / `304`.
3. **Giao diện Web Hybrid Client-First (`/`):**
   - Quét trực tiếp bằng **Camera trên trình duyệt (Web Worker offline, 0 tải Server)**, tự động chuyển lên Server khi gặp ảnh quá khó.
   - Tích hợp sẵn Upload ảnh, Quét hàng loạt (xuất JSON/CSV), Tạo mã QR và Dashboard giám sát Server thời gian thực.
4. **Chống nghẽn & Bảo mật chuẩn Production:**
   - **Piscina Worker Pool** tách khỏi Event Loop (`sharp.concurrency(1)` tránh tranh chấp luồng).
   - **`@fastify/under-pressure`** tự xả tải sớm (`503` + `Retry-After`) khi Event Loop / RAM / Queue chạm ngưỡng.
   - **SHA-256 LRU Cache + Single-Flight** đạt **~948 req/s** ở các ảnh trùng lặp và **~160 req/s** cho ảnh mới hoàn toàn với độ trễ Event Loop p95 chỉ **~16 ms**.
   - Chống **SSRF** (`undici` DNS pinning + `ipaddr.js`), chống **bom giải nén ảnh** (giới hạn 16 MP), kiểm tra **magic bytes** (`file-type`), **Rate Limit** và tùy chọn **API Key**.

---

## Tài liệu Kiến trúc & Báo cáo Chi tiết Theo Từng Giai đoạn

- [ARCHITECTURE.md — Tài liệu Kiến trúc Tổng thể Hệ thống](ARCHITECTURE.md)
- [Giai đoạn 1: Khảo sát Tính năng, Chống Nghẽn & Tương thích](docs/01-phase1-research-and-requirements.md)
- [Giai đoạn 2: Thiết kế Kiến trúc Hệ thống & Phân công Agent](docs/02-phase2-system-architecture.md)
- [Giai đoạn 3: Báo cáo Triển khai Mã nguồn](docs/03-phase3-implementation-report.md)
- [Giai đoạn 4: Kết quả Kiểm thử (34/34), Stress Test & Audit Bảo mật](docs/04-phase4-qa-benchmark-security-audit.md)
- [Giai đoạn 5: Hướng dẫn Vận hành 1-Click & Triển khai Production](docs/05-phase5-deployment-and-user-guide.md)
- [Nghiên cứu nền tảng về Model & Giải pháp QR](docs/qr_research_report.md)

---

## Đường dẫn Hệ thống

| Đường dẫn | Mục đích |
| :--- | :--- |
| `/` | Giao diện Web Studio (Tiếng Việt) |
| `/docs` | Tài liệu API tương tác (Swagger UI) |
| `/v1/stats` | Thống kê trực tiếp Worker Pool, Cache, RAM, Event Loop |
| `/healthz` | Liveness probe |
| `/readyz` | Readiness probe (chịu trách nhiệm bởi `@fastify/under-pressure`) |
| `/metrics` | Prometheus metrics |
