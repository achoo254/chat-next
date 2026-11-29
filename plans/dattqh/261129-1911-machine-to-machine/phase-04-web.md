# Pha 4: web

Tier M · Phụ thuộc: pha 1 (làm song song với pha 3)

## Việc

- Quản lý máy › chi tiết máy: công tắc "Nhận việc từ máy khác của tôi" (giải thích ngắn: máy khác giao việc cho AI ở đây và, nếu
  bật `remote-exec` trên máy, chạy lệnh), trạng thái `remote-exec` (chỉ đọc, kèm lệnh bật).
- "Thiết bị của tài khoản" và danh sách kết nối của máy: kết nối từ máy hiện tên máy nguồn, không có nút thu hồi riêng (tắt công
  tắc là cắt).
- Thẻ duyệt cho tool `machine_*`: máy đích, thư mục, nội dung tin hoặc lệnh.
- Push khi bật công tắc (như thiết bị mới).
- Đủ ba ngôn ngữ vi, en, zh-CN; tên sản phẩm lấy từ `brand.config.json`.

## Kiểm

- Test web: công tắc gọi đúng RPC, hiện lỗi khi thất bại; thẻ duyệt hiện đủ trường.
- Kiểm trên Chrome desktop sau deploy.
