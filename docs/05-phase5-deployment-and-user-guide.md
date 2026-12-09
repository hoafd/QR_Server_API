# Giai đoạn 5: Hướng dẫn Vận hành (1-Click) & Triển khai Production

Tài liệu này dành riêng cho **người không biết lập trình** để khởi chạy, sử dụng, giám sát và triển khai **QR Server Studio** một cách an toàn và dễ dàng nhất.

---

## 1. Khởi chạy Nhanh bằng 1 Cú Nhấp Chuột (Windows)

Bạn chỉ cần làm đúng **1 bước**:
1. Mở thư mục `C:\Users\hkagona\Downloads\QR-Server`.
2. Nhấp đúp vào file **`start.bat`**.

Script `start.bat` sẽ tự động làm toàn bộ mọi thứ giúp bạn:
- Kiểm tra máy đã cài Node.js hay chưa.
- Tự tạo file cấu hình `.env` từ `.env.example` nếu chưa có (kể cả khi chạy `npm start` bằng terminal cũng tự tạo, bạn **không cần tạo tay**).
- Tự cài thư viện (`npm install`) nếu thư mục `node_modules` chưa tồn tại.
- Cho phép bạn **chọn cổng (Port) muốn chạy** (chỉ cần nhấn `Enter` để dùng cổng mặc định **`3717`**, hoặc nhập số cổng bất kỳ như `8080`).
- Khởi động Server tại địa chỉ **`http://localhost:3717`** (hoặc cổng bạn vừa chọn).

### Các đường dẫn hữu ích sau khi khởi động (cổng mặc định `3717`):
- **Giao diện Web sử dụng trực tiếp (Tiếng Việt):** `http://localhost:3717`
- **Tài liệu API tương tác (Swagger UI — bấm nút Try it out để test):** `http://localhost:3717/docs`
- **Kiểm tra server sống (`/healthz`) & sẵn sàng (`/readyz`):** `http://localhost:3717/healthz`
- **Số liệu Prometheus (cho Grafana):** `http://localhost:3717/metrics`

---

## 2. Hướng dẫn Sử dụng 5 Tính năng trên Giao diện Web

1. **Tab Quét Camera (Hybrid):** Nhấn *Bật Camera* và đưa mã QR vào khung ngắm. Trình duyệt tự giải mã ở tốc độ 5 FPS (**không tốn CPU của server**). Nếu mã quá mờ hoặc ngược sáng, nhấn nút **"Ảnh khó? Gửi Server giải mã sâu"** để máy chủ chạy chuỗi 4 tầng xử lý.
2. **Tab Quét Ảnh / URL:** Kéo-thả ảnh, nhấn `Ctrl+V` để dán ảnh chụp màn hình, hoặc dán link ảnh online. Tích chọn *"Ưu tiên quét trên trình duyệt trước"* để tiết kiệm tối đa tài nguyên server.
3. **Tab Quét Hàng Loạt:** Kéo-thả cùng lúc tối đa **15 ảnh**, xem bảng kết quả và xuất ra file **Excel (CSV)** hoặc **JSON**.
4. **Tab Tạo Mã QR:** Chọn loại nội dung (Văn bản/URL, Wi-Fi, Danh bạ vCard, Email, Điện thoại, Tọa độ), chọn màu, tải logo thương hiệu nếu muốn, sau đó nhấn **Tải PNG** hoặc **Tải SVG**.
5. **Tab Giám sát Server:** Xem trực tiếp số luồng Worker đang chạy, thanh tải Hàng đợi (Queue), tỷ lệ Cache Hit, RAM và độ trễ Event Loop.

---

## 3. Cấu hình Bảo mật & Tối ưu khi Đưa lên Server Thật (Production)

Mở file `.env` (bằng Notepad) và chỉnh các dòng quan trọng sau trước khi public lên Internet:

```ini
# Bật mật khẩu bảo vệ API (đặt chuỗi ngẫu nhiên dài, nhiều key ngăn cách bằng dấu phẩy)
API_KEYS=khoa-bi-mat-cua-ban-2026

# Giới hạn số lần gọi / phút trên mỗi IP hoặc API Key
RATE_LIMIT_MAX=120

# Số luồng xử lý song song (nên để trống để tự động = số lõi CPU - 1, tối đa 4)
WORKER_THREADS=

# Chặn tuyệt đối quét URL nội bộ (luôn giữ false trên Production!)
ALLOW_PRIVATE_URLS=false
```

> [!IMPORTANT]
> - Khi đưa lên mạng Internet công khai, hãy đặt **Nginx / Caddy / Cloudflare** phía trước để bật **HTTPS** (trình duyệt bắt buộc HTTPS mới cho phép mở Camera trên tên miền thật; chỉ `localhost` mới mở được camera qua HTTP).
> - Khuyến nghị chặn đường dẫn `/metrics` ở lớp reverse proxy (chỉ cho mạng nội bộ hoặc Prometheus truy cập).

---

## 4. Triển khai bằng Docker (1 Lệnh duy nhất)

Dự án đã tích hợp sẵn [`Dockerfile`](../Dockerfile) (chạy user không có quyền root `node`, image nhẹ `node:22-slim`, có sẵn `HEALTHCHECK`) và [`docker-compose.yml`](../docker-compose.yml):

```bash
# Chạy cổng mặc định 3717
docker compose up -d --build

# Hoặc chạy trên cổng khác (ví dụ 8080)
PORT=8080 docker compose up -d --build
```

Để kiểm tra log hoạt động:
```bash
docker compose logs -f qr-server
```

---

## 5. Các Lệnh Kiểm tra Sức khỏe Hệ thống (Dành cho Kỹ thuật / Bảo trì)

- Chạy lại toàn bộ 34 bài kiểm thử tự động: `npm test`
- Chạy lại bài đo tải & chống nghẽn Event Loop: `npm run benchmark`
- Chạy chế độ tự reload khi sửa file: `npm run dev`
