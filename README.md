# QR Server Studio — Máy chủ API Quét & Tạo Mã QR Tốc độ Cao (Chống Nghẽn)

Giải pháp **QR API Server + Giao diện Web Hybrid Client-First** hoàn chỉnh trên **Node.js (Fastify v5 + Piscina Worker Pool + Sharp + ZXing-WASM + ZBar-WASM + WeChat CNN/SR)**, thiết kế để chạy mượt trên CPU thường, 100% offline không cần Python hay GPU, tối ưu giao diện cho điện thoại và có đầy đủ lớp bảo vệ chống nghẽn / chống tấn công.

---

## Khởi chạy nhanh (Không cần biết code)

- **Windows (1-Click):** Nhấp đúp **`start.bat`** → tự tạo `.env` nếu chưa có, tự cài `node_modules` lần đầu, cho phép **chọn cổng (Port)** (nhấn `Enter` dùng mặc định **`3717`**), kiểm tra nhanh Firewall và tự mở trình duyệt **`http://localhost:3717`**.
- **Truy cập từ Điện thoại / Tailscale / LAN:**
  - **Cách khuyên dùng (mở được cả Camera trên điện thoại, không cần mở Firewall):** Bật server rồi chạy `tailscale serve --bg 3717` để lấy link **HTTPS**.
  - **Truy cập trực tiếp qua IP (`http://<IP-Tailscale>:3717`):** Nhấp đúp **`check-network.bat`** (hoặc `npm run check:network`) để kiểm tra 5 bước và tự động mở Windows Firewall cho cổng đang dùng.
- **Terminal:**
  ```bash
  npm install
  npm start                    # Chạy cổng mặc định 3717 (tự tạo .env nếu chưa có)
  npm start -- --port 8080     # Hoặc chọn cổng tùy ý qua tham số --port / -p
  npm test                     # Chạy bộ kiểm thử tự động (35/35 pass)
  npm run bench                # Chạy benchmark tải & độ trễ Event Loop
  ```
- **Docker:**
  ```bash
  docker compose up -d --build                 # Mặc định cổng 3717
  PORT=8080 docker compose up -d --build       # Hoặc chọn cổng tùy ý
  ```

---

## Tính năng chính

1. **Giải mã QR đa tầng siêu bền bỉ (`POST /v1/qr/decode`, `POST /v1/qr/decode/batch`):**
   - Hỗ trợ upload file (`multipart/form-data`), raw binary (`image/*`), JSON `base64`/`dataUri`, và URL từ xa (có chống SSRF).
   - Chuỗi 4 tầng tự động leo thang: **Fast ZXing (~10 ms)** → **Sharp tiền xử lý + Quiet Zone + LocalAverage/Invert/Rotate** → **ZBar Grayscale** → **WeChat CNN+SR & SAHI 2×2** cho ảnh mờ, nhỏ, xoay, mất viền trắng.
   - Tự động phân tích nội dung: **URL, Wi-Fi, vCard, VietQR (EMVCo), Email, Điện thoại, Geo**.
2. **Tạo mã QR tùy biến (`GET/POST /v1/qr/generate`, `POST /v1/qr/generate/batch`):**
   - Xuất `png`, `svg`, `webp`, `dataUrl`; tùy chỉnh kích thước, màu sắc, viền trắng, chèn logo ở giữa (tự động nâng sửa lỗi lên `ECC H`), hỗ trợ cache `ETag` / `304`.
3. **Giao diện Web Hybrid Client-First (`/`) & Hướng dẫn API trực tiếp (`/guide`):**
   - Thiết kế **Mobile-First** (thanh điều hướng đáy màn hình trên điện thoại, khung camera 3:4, chống auto-zoom iOS).
   - Quét trực tiếp bằng **Camera trên trình duyệt (Web Worker offline, 0% tải Server)**, tự động chuyển lên Server khi gặp ảnh quá khó.
   - Trang **`/guide`** tích hợp sẵn hướng dẫn API tiếng Việt, sinh code mẫu **cURL / JavaScript / Python** theo đúng địa chỉ Server đang chạy và **Live Tester** thử gọi API ngay trên web.
4. **Chống nghẽn & Bảo mật chuẩn Production:**
   - **Piscina Worker Pool** tách khỏi Event Loop (`sharp.concurrency(1)` tránh tranh chấp luồng).
   - **`@fastify/under-pressure`** tự xả tải sớm (`503` + `Retry-After`) khi Event Loop / RAM / Queue chạm ngưỡng.
   - **SHA-256 LRU Cache + Single-Flight**: đạt **~948 req/s** (cache hit) và **~160 req/s** (ảnh mới, 4 lõi) với độ trễ Event Loop p95 chỉ **~16 ms**; trên **1 lõi CPU** đạt **~90–120 ảnh/s** (ảnh rõ), **~12–25 ảnh/s** (ảnh chụp điện thoại) và **~1 ảnh/s** (ảnh không có QR quét cạn 4 tầng).
   - Chống **SSRF** (`undici` DNS pinning + `ipaddr.js`), chống **bom giải nén ảnh** (giới hạn `16 MP`), kiểm tra **magic bytes** (`file-type`), **Rate Limit** và tùy chọn **API Key**.

---

## Đường dẫn Hệ thống

| Đường dẫn | Mục đích |
| :--- | :--- |
| `/` | Giao diện Web Studio (Hybrid Camera, Upload, Hàng loạt, Tạo QR, Giám sát) |
| `/guide` | **Trang Hướng dẫn API tiếng Việt** (Code mẫu Copy 1 chạm + Live API Tester) |
| `/docs` | Tài liệu API tương tác chuẩn OpenAPI 3.0 (**Swagger UI**) |
| `/v1/stats` | Thống kê trực tiếp Worker Pool, Cache, RAM, Event Loop (JSON) |
| `/healthz` | Liveness probe |
| `/readyz` | Readiness probe (quản lý bởi `@fastify/under-pressure`) |
| `/metrics` | Prometheus metrics |

---

## Tài liệu Dự án & Báo cáo Theo Giai đoạn

- **[API.md — Tài liệu Tích hợp API đầy đủ (Endpoints, Code mẫu, Sức tải 1 lõi & Bảng mã lỗi)](API.md)**
- **[ARCHITECTURE.md — Tài liệu Kiến trúc Tổng thể Hệ thống](ARCHITECTURE.md)**
- [Giai đoạn 1: Khảo sát Tính năng, Chống Nghẽn & Tương thích](docs/01-phase1-research-and-requirements.md)
- [Giai đoạn 2: Thiết kế Kiến trúc Hệ thống & Phân công Agent](docs/02-phase2-system-architecture.md)
- [Giai đoạn 3: Báo cáo Triển khai Mã nguồn](docs/03-phase3-implementation-report.md)
- [Giai đoạn 4: Kết quả Kiểm thử, Stress Test & Audit Bảo mật](docs/04-phase4-qa-benchmark-security-audit.md)
- [Giai đoạn 5: Hướng dẫn Vận hành 1-Click & Triển khai Production](docs/05-phase5-deployment-and-user-guide.md)
- [Nghiên cứu nền tảng về Model & Giải pháp QR](docs/qr_research_report.md)
