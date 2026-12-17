# Web Attachment & Local OCR Scanner

Bộ tiện ích trình duyệt (Manifest V3) kết hợp máy chủ OCR chạy cục bộ (`http://127.0.0.1:8765`) dùng cho các tác vụ thu thập tệp đính kèm trên trang web, trích xuất văn bản từ ảnh/PDF, lọc theo từ khóa tùy chỉnh và xuất báo cáo Excel 2 sheet.

## Thành phần chính

- `manifest.json`: Cấu hình extension Manifest V3 (`activeTab`, `scripting`, `sidePanel`, `storage` và quyền truy cập `127.0.0.1:8765` / `localhost:8765`).
- `background.js`: Service worker hỗ trợ mở Side Panel và chuyển tiếp yêu cầu `/health` và `/ocr` tới local OCR server.
- `popup.html` & `popup.js`: Giao diện popup cho phép nhập từ khóa lọc (lưu lại qua `chrome.storage.local`), chạy quét & OCR, lọc nhóm có tệp khớp từ khóa và xuất file `.xls` (2 sheet: `Tong_hop`, `Chi_tiet_tep`).
- `sidepanel.html` & `sidepanel.js`: Giao diện bảng bên (Side Panel) dùng chung logic với popup.
- `ocr_server.py`: HTTP server đa luồng nhận `data_url` (ảnh hoặc PDF tối đa 8 trang), tiền xử lý ảnh (`Pillow`) và gọi `tesseract.exe` (`vie+eng` hoặc `eng`, `--psm` `6` hoặc `11`).
- `REQUIREMENTS_OCR.txt`: Danh sách gói Python (`Pillow`, `pypdfium2`).

## Cách sử dụng

1. Cài **Tesseract OCR** (khuyến nghị bản 5.x, kèm gói ngôn ngữ nếu cần).
2. Cài thư viện Python:
   ```bash
   py -3 -m pip install -r REQUIREMENTS_OCR.txt
