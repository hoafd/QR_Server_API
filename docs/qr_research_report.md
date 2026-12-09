# Báo cáo Tổng hợp: Giải pháp & Tối ưu Quét Mã QR cho JavaScript (Node.js & Web)

Báo cáo được tổng hợp từ kết quả nghiên cứu song song của 3 agent: **Diễn đàn & Thực chiến** (Reddit, Stack Overflow, GitHub, Juejin/V2EX), **Cuộc thi & SOTA Benchmarks** (BoofCV, Dynamsoft, QReader/QRDet, arXiv), và **Triển khai JS / ONNX / WASM**.

---

## 1. Bảng Benchmark Thực tế & Cuộc thi

### A. Benchmark trình duyệt & JS thực tế (Tapirscan *Retail Barcode Benchmark*)
Thử nghiệm trên tập ảnh sản phẩm thực tế (mờ, xoay, độ phân giải thấp, ánh sáng kém):

| Thư viện / API | Recall (Tỉ lệ đọc được) | Độ trễ trung vị | Ghi chú thực chiến |
| :--- | :---: | :---: | :--- |
| **Chrome Native `BarcodeDetector`** | **92.0%** | **15.3 ms** | Nhanh nhất, dùng phần cứng OS (Vision/ML Kit), nhưng thiếu trên Firefox và không đồng đều trên iOS WebView. |
| **`@undecaf/zbar-wasm`** | **84.5%** | 43.0 ms | Rất nhẹ (~330 KB WASM), tốt cho ảnh phẳng, yếu khi nghiêng nặng hoặc đảo màu. License LGPL-2.1. |
| **`Sec-ant/zxing-wasm`** | **76.6%** | **12.3 ms** | Chuẩn công nghiệp cho Node.js & Web (Apache-2.0, SIMD), cân bằng tốt nhất giữa tốc độ, kích thước và đa nền tảng. |
| **`wechat-qrcode-wasm` / `qr-scanner-wechat`** | Vượt trội ở ca khó | 70–95 ms | Chạy OpenCV `wechat_qrcode` (`detect.onnx` 985 KB + `sr.onnx` 26 KB). Mạnh nhất cho QR nhỏ, mờ, lóa, cong, chụp xa. |

### B. Benchmark học thuật & công nghiệp (BoofCV Dataset: 536 ảnh / 1.232 mã QR / 16 loại lỗi)
Theo đánh giá mở rộng từ BoofCV & Dynamsoft:

| Engine | Loại | Tỉ lệ đọc tổng thể | Thời gian TB | Điểm mạnh / Yếu |
| :--- | :---: | :---: | :---: | :--- |
| **Dynamsoft Barcode Reader** | Thương mại | **84.75%** | ~116 ms | #1 ở 14/16 hạng mục khó (mờ, cong, lóa sáng, version cao). |
| **BoofCV** | Open-Source (Java) | **60.69%** | ~105 ms | Mạnh nhất trong nhóm thuật toán cổ điển, nhưng **chưa có bản WASM/JS chính thức**. |
| **OpenCV WeChat QR** | Open-Source (CNN+SR) | **48.89%** | ~758 ms (CPU full) | Rất mạnh khi mã bị hỏng, mờ, chụp từ điện thoại; tốn CPU nếu chạy trên toàn bộ ảnh lớn. |
| **ZBar** | Open-Source (C) | **38.95%** | ~157 ms | Tốt trên ảnh phẳng/rõ, rớt nhanh khi nghiêng hoặc độ phân giải thấp. |
| **ZXing (bản cũ)** | Open-Source | **31.87%** | ~180 ms | Bản `zxing-cpp` hiện đại nhanh hơn 5–50× (15–45 ms) và cải thiện mạnh nhờ `tryDownscale`, `LOCAL_AVERAGE`. |

> [!TIP]
> **Khả năng chịu góc nghiêng:** Theo benchmark của `QReader`, góc xoay tối đa đọc được đạt **79°** (QReader/YOLOv8) so với **46°** (OpenCV `QRCodeDetector`) và **17°** (Pyzbar thuần). Trong các bộ ảnh đối kháng/che khuất góc (*finder pattern* lỗi), **WeChat QR** đạt **55%–86%**, vượt trội nhóm cổ điển (~33%–38%).

---

## 2. Kỹ thuật SOTA từ các Cuộc thi & Cộng đồng Tối ưu

### 1) Tuyệt đối không dùng AI giải mã đầu-cuối; luôn kết hợp Hybrid
Mã QR dùng thuật toán sửa lỗi toán học chính xác **Reed-Solomon**. Mọi giải pháp thắng cuộc/SOTA đều tách làm 2 việc:
- **Neural Network** chỉ làm nhiệm vụ: *Tìm vị trí (Localization)* + *Làm nét/Khử mờ (Restoration)*.
- **Classical Decoder** (`zxing-cpp` / `zxing-wasm`) làm nhiệm vụ: *Giải mã bit & Reed-Solomon*.

### 2) Detect 4 góc (Polygon / OBB / Keypoint) + Homography Warp thay vì chỉ Crop hình chữ nhật
- **Vấn đề:** Nếu bạn chỉ crop theo khung chữ nhật thẳng (*axis-aligned bounding box*), mã QR bị chụp nghiêng vẫn bị méo phối cảnh bên trong khung cắt $\rightarrow$ bộ giải mã lưới vuông vẫn trượt.
- **Giải pháp SOTA:**
  - Dùng model trả về **4 đỉnh tứ giác** (như **WeChat `detect.onnx`**, **QRDet segmentation**, hoặc **YOLOv8-Pose / KP-YOLO** dự đoán 4 góc).
  - Biến đổi phối cảnh (**Homography / `warpPerspective`**) để kéo mã QR về hình vuông phẳng trước khi giải mã.
  - **Trong JS/Node.js không cần OpenCV:** Dùng thư viện **`homography`** ([Eric-Canas/Homography.js](https://github.com/Eric-Canas/Homography.js), MIT) hoặc **`perspective-transform`** ([skcheese/perspective-transform](https://github.com/skcheese/perspective-transform)) thao tác trực tiếp trên `Uint8Array` từ `sharp` hoặc `ImageData`.

### 3) Bắt buộc chừa Quiet Zone (viền trắng) & Chống ánh sáng gắt
- **Quiet Zone Padding:** Crop sát 4 cạnh QR sẽ làm `jsQR` và `zxing` báo lỗi im lặng. Luôn mở rộng vùng cắt thêm **10%–15% (hoặc 20–30 px nền trắng)** xung quanh 4 cạnh.
- **Binarization cục bộ:** Ngưỡng toàn cục (`threshold(128)`) chết chắc khi có bóng râm hoặc lóa sáng. Luôn bật `binarizer: "LocalAverage"` trong `zxing-wasm`, hoặc dùng thuật toán **Sauvola / Niblack** (thư viện WASM/JS `brandonmpetty/Doxa`, hoặc tự viết *Integral Image* $O(1)$/pixel trên `Uint8Array`).

### 4) SAHI (Tiling) & Super-Resolution cho QR siêu nhỏ / mờ
- **Ảnh 4K/8K chứa QR siêu nhỏ (hóa đơn, kho vận, drone):** Nếu resize cả ảnh về `640x640`, mã QR nhỏ biến mất. Kỹ thuật **SAHI (Slicing Aided Hyper Inference)** cắt ảnh thành các ô gối đầu (ví dụ `512x512` overlap 20%) rồi chạy batch detector, sau đó gộp box bằng NMS.
- **Khử mờ / Phóng đại:** Model **`sr.onnx` của WeChat (~26 KB)** hoặc nghiên cứu mới **`ADNet` / `EG-Restormer`** ([arXiv:2510.12098](https://arxiv.org/abs/2510.12098)) dùng bộ định tuyến đánh giá độ mờ (*Blur Severity Routing*): ảnh rõ đi thẳng, chỉ ảnh mờ mới qua mạng khử mờ $\rightarrow$ tăng **+8.67%** tỉ lệ đọc và giảm **~19%** độ trễ trung bình.

### 5) Các "bẫy" thực tế trên Camera trình duyệt (đặc biệt iOS Safari)
Tổng hợp từ GitHub Issues & Stack Overflow (khi dùng `html5-qrcode` hoặc WebRTC):
1. **Lỗi `NotReadableError` khi gọi `getCameras()` trên iOS:** Gọi `getCameras()` mở/đóng stream tạm ngay trước `.start()` khiến WebKit chưa kịp nhả camera. Cách sửa: bỏ qua `getCameras()`, gọi thẳng `getUserMedia({ video: { facingMode: 'environment' } })` trong user gesture (hoặc đợi 300–400 ms).
2. **Không truyền `aspectRatio: 1`:** Gây crash constraint trên iOS WebKit; hãy lấy khung hình tự nhiên (4:3 hoặc 16:9) rồi crop khung ngắm bằng CSS/Canvas.
3. **Mờ cận cảnh trên iPhone 13 Pro+ (Macro lens):** Thêm `{ advanced: [{ focusMode: "continuous" }, { zoom: 2.0 }] }` để giữ nét ở khoảng cách gần.
4. **Chống nóng máy & giật UI:** Giới hạn tốc độ quét ở **5–10 FPS** (`maxScansPerSecond`) và độ phân giải stream khoảng `1280px`, đưa toàn bộ việc giải mã vào **Web Worker** với `OffscreenCanvas` / `createImageBitmap`.

---

## 3. Danh sách Model & Gói mã nguồn mở sẵn sàng cho Node.js & Web

> [!WARNING]
> **Lưu ý cực kỳ quan trọng về Bản quyền (License) khi làm sản phẩm thương mại:**
> Các trọng số (weights) của **Ultralytics YOLOv8 / YOLOv11** (như `qrdet`, `Piero2411/YOLOV8s-Barcode-Detection`) dính giấy phép **AGPL-3.0**. Nếu bạn export sang `.onnx` và chạy trên backend Node.js phục vụ người dùng (SaaS) mà không mua Enterprise License, bạn có nghĩa vụ mở mã nguồn toàn bộ hệ thống.
> **Giải pháp an toàn 100% cho thương mại (Apache-2.0 / MIT):** Dùng bộ model **OpenCV WeChat QRCode** (`detect.onnx` + `sr.onnx`), **`zxing-wasm`**, hoặc tự train detector bằng **YOLOX-Nano** / **RT-DETR v2** (Apache-2.0).

| Tên Model / Gói | Nguồn / Repo | Kích thước | License | Hỗ trợ Node.js & Web |
| :--- | :--- | :---: | :---: | :--- |
| **WeChat QRCode ONNX** (`detect.onnx`, `sr.onnx`) | [HuggingFace `opencv/qrcode_wechatqrcode`](https://huggingface.co/opencv/qrcode_wechatqrcode) | **~985 KB** + **~26 KB** | **Apache-2.0** | Chạy qua `onnxruntime-node` / `onnxruntime-web` |
| **`wechat-qrcode-wasm`** | [PPKunOfficial/wechat-qrcode-wasm](https://github.com/PPKunOfficial/wechat-qrcode-wasm) | WASM ~0.97 MB gz + ~1 MB model | **Apache-2.0** | Gói gọn OpenCV 5 + WeChat CNN/SR + ZXing trong 1 WASM (Web & Node) |
| **`qr-scanner-wechat`** | [antfu/qr-scanner-wechat](https://github.com/antfu/qr-scanner-wechat) | ~2.5 MB gz | MIT / Apache-2.0 | Chủ yếu cho Web Browser (tải bất đồng bộ) |
| **`zxing-wasm`** | [Sec-ant/zxing-wasm](https://github.com/Sec-ant/zxing-wasm) | ~830 KB – 1.17 MB WASM | **Apache-2.0** | **Tốt nhất** cho cả Node.js, Web, Bun, Deno (có WASM SIMD) |
| **`barcode-detector`** | [Sec-ant/barcode-detector](https://github.com/Sec-ant/barcode-detector) | Ponyfill dùng `zxing-wasm` | **Apache-2.0** | Web (tận dụng Native API khi có, tự fallback sang WASM) |
| **`@undecaf/zbar-wasm`** | [undecaf/zbar-wasm](https://github.com/undecaf/zbar-wasm) | ~330 KB WASM | LGPL-2.1 | Cả Node.js & Web (hỗ trợ cả trình duyệt cũ không có SIMD) |
| **`qrdet`** (`qrdet-n`, `qrdet-s`) | [Eric-Canas/qrdet](https://github.com/Eric-Canas/qrdet) | 6.59 MB / 22.9 MB (`.pt` $\rightarrow$ `.onnx`) | **AGPL-3.0** (weights) | Export `.onnx` chạy qua `onnxruntime-node` / `onnxruntime-web` |
| **`YOLOV8s-Barcode-Detection`** | [HuggingFace `Piero2411`](https://huggingface.co/Piero2411/YOLOV8s-Barcode-Detection) | 22.5 MB (mAP@0.5 QR: **0.992**) | **AGPL-3.0** | Export `.onnx` (detect cả EAN13, Code128, QR) |
| **`YOLOX-Nano`** (nếu tự train) | [Megvii-BaseDetection/YOLOX](https://github.com/Megvii-BaseDetection/YOLOX) | Vài MB (ONNX) | **Apache-2.0** | An toàn thương mại nếu muốn detector kiểu YOLO chạy `onnxruntime` |
| **`Homography.js`** | [Eric-Canas/Homography.js](https://github.com/Eric-Canas/Homography.js) | Nhẹ (thuần JS) | **MIT** | Kéo phẳng 4 góc phối cảnh trên Node.js & Web không cần OpenCV |

---

## 4. Kiến trúc Cascade Đề xuất (Tối ưu Tốc độ + Độ chính xác + Chi phí CPU)

Áp dụng đúng nguyên tắc **"nhận diện khung nhẹ trước, cắt vùng nhỏ đưa vào xử lý mạnh sau"** kết hợp **Fast-path**:

```mermaid
flowchart TD
    A["Ảnh đầu vào (Web hoặc Node.js)"] --> B["Tầng 1: Fast-Path (~5-15 ms)"]
    B --> B1["Resize ~1000px + zxing-wasm (tryHarder: false)"]
    B1 -->|"Đọc được (~75-85% trường hợp)"| Z["Trả kết quả ngay (0% tốn AI)"]
    B1 -->|"Trượt (mờ, nhỏ, nghiêng, lóa)"| C["Tầng 2: AI Detector nhẹ (~25-50 ms)"]
    C --> C1["Letterbox 640x640 -> WeChat detect.onnx (Apache-2.0) hoặc YOLO-QR"]
    C1 -->|"Tìm thấy tọa độ 4 góc / bbox"| D["Tầng 3: Crop gốc + Xử lý mạnh (~15-30 ms)"]
    D --> D1["Cắt từ ảnh gốc + 15% Quiet Zone"]
    D1 --> D2["Kéo phẳng 4 góc (Homography.js) nếu bị nghiêng"]
    D2 --> D3["Làm nét (WeChat sr.onnx ~26KB) + LocalAverage + tryHarder"]
    D3 --> Z2["Trả kết quả cuối cùng"]
```

### Tối ưu Production cho Node.js & Web
1. **Trên Browser (Client-side):**
   - Dùng `Sec-ant/barcode-detector` trong **Web Worker** (`OffscreenCanvas`, 5–10 FPS) để giải quyết đa số ca ngay trên máy người dùng (0 tải cho server).
   - Self-host file `.wasm` thay vì dùng CDN mặc định để giảm độ trễ và tránh lỗi CSP.
2. **Trên Node.js (Backend):**
   - Dùng **`piscina`** (`worker_threads`) + `transferList` (zero-copy `ArrayBuffer` từ `sharp(...).raw()`) để không làm nghẽn Event Loop.
   - **Cache 1 lần duy nhất** `ort.InferenceSession` và instance WASM trong mỗi worker thread.
   - Đặt `maxThreads <= os.cpus().length - 1` và giới hạn `intraOpNumThreads: 1..2` trong `onnxruntime-node` để tránh xung đột luồng với `libuv` threadpool của `sharp`.
   - Nếu ảnh đầu vào là tài liệu 4K có nhiều QR nhỏ li ti và Tầng 2 trên ảnh 640px bị sót, bổ sung bước chia lưới **SAHI 2x2 / 3x3 có overlap 15–20%** chỉ khi các tầng trước đều trả về rỗng.
