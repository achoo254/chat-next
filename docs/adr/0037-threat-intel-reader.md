# ADR 0037: Đọc tin an ninh từ các nhóm (tình báo)

Trạng thái: **bị thay thế bởi [ADR 0051](./0051-remove-news-collection.md)** (18/12/2026: thu thập tin đã gỡ hẳn). Đã chấp nhận (04/12/2026). Dựa trên [ADR 0028](./0028-ai-in-conversation.md) (AI chỉ chạy trên máy tunelo của người dùng).
Phần lưu và hiển thị nằm ở Hành Trình (`hanhtrinh-next`, `docs/intel.md`); ADR này ghi phần của Chat và máy tunelo. Thay một phần bởi [ADR 0044](./0044-intel-bot-and-lean-knowledge.md) (07/12/2026): xem tin qua bot «Tình báo», Knowledge bỏ Nguồn dữ liệu và Bộ sưu tập.

## Bối cảnh

Chủ tài khoản theo dõi tin an ninh trong nhiều nhóm Telegram. Họ muốn lọc ra tin liên quan đến công việc, gộp tin trùng, và xem ở một
chỗ riêng tư, mà không để người lạ viết chỉ dẫn vào AI của họ và không để dữ liệu của chủ rời máy ngoài một dịch vụ AI duy nhất.

## Quyết định

- **Chỉ đọc, từng nhóm một:** chủ bật "Nguồn tình báo" cho từng cuộc trò chuyện (`IntelSources`). Chỉ Telegram. Nhóm bị ẩn khỏi AI thì không
  bao giờ được đọc. Máy không viết vào nhóm nào và không hành động gì trên tin tìm thấy.
- **Chạy trên máy tunelo của chủ** (`IntelReader`, mỗi phút một lượt), không chạy trên server. Máy dùng chính khoá Jev của chủ; Jev là dịch
  vụ ngoài duy nhất và không nhận tên miền, IP, thương hiệu, sản phẩm của chủ (danh sách theo dõi nằm trên máy và được thay bằng nhãn trước
  khi hỏi).
- **Ngưỡng:** từ 0,9 là nóng, từ 0,6 đến dưới 0,9 là tóm tắt, dưới 0,6 là «ít liên quan» (06/12/2026: trước đó bị bỏ; chủ chọn nhóm nguồn nên giữ mọi tin, điểm chỉ để xếp, migration KB `0018`). Tin chưa kiểm chứng không bao giờ nóng. Tin trùng gộp thành một mục,
  đếm số nhóm nhắc tới. Server kiểm lại ngưỡng và tự quyết bậc, máy không thể ép một tin thành nóng.
- **Tin trông như rò rỉ dữ liệu của chủ** không đi tiếp (không tới Jev, không vào mục tin): bản ghi được ghi vào thư mục cờ trên máy, đặt
  bằng cấu hình máy (`chat-intel-config.json`), không ghi đường dẫn vào repo.
- **Chỉ chữ:** văn bản được làm sạch, vô hiệu hoá liên kết và cắt ngắn trước khi giữ. Không tải tệp, không mở liên kết.
- **Giao cho Hành Trình bằng scope riêng `ht:intel`:** mức `on` của `tunelo config hanhtrinh` đã gồm scope này cùng `ht:read ht:write ht:money`,
  nên một máy vừa đọc tin vừa giữ các công cụ khác của Hành Trình; không có mức riêng cho tình báo. `add_intel_items` không nằm trong
  `allowedTools` của nhóm nào, nên tin nhắn lạ không thể sai một AI gọi nó dù máy ở `on`. Bộ đẩy chạy khi mức không phải `off`.
- **Gửi theo lô và gửi lại khi đổi:** `IntelPusher` gửi tối đa 20 mục mỗi lần; mục đã gửi được đánh dấu theo `lastAt`, mục thay đổi vì nhóm
  khác nhắc tới được gửi lại cùng khoá (mã mục) để cập nhật. Lỗi thì giữ lại và thử ở lượt sau.

## Hệ quả

- Máy tunelo phải mở để tin về; tin chỉ giữ trên máy 30 ngày hoặc tới khi được gửi.
- Chủ không dùng được cùng lúc công cụ Hành Trình cho AI và việc gửi tin trên cùng một máy (hai mức loại trừ nhau); đây là cái giá của việc
  loại cửa tiêm chỉ dẫn.
- Muốn thêm nền tảng ngoài Telegram phải mở một ADR mới. AI đọc tin ngược lại để đề xuất: [ADR 0039](./0039-threat-intel-ai-triage.md).
- Từ ADR 0040 / 05/12/2026: tin lưu trong Knowledge của Chat (`kb.intel_items`, tool MCP `kb_intel_add_items` scope `kb:write`, bật cùng `KB_ENABLED`); phần Hành Trình ở trên là lịch sử.
- Từ [ADR 0041](./0041-intel-sources-on-server.md) / 05/12/2026: danh sách nguồn và vị trí đã đọc nằm trên máy chủ, một danh sách cho tài khoản; chủ chọn một máy kéo tin có khoá Cố vấn, chỉ máy đó đọc. Danh sách riêng của từng máy (`chat-intel.json`, khung `ChatIntel*`) là lịch sử.
