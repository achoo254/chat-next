# ADR 0042: Menu Kiến trúc, bảng riêng trong Knowledge, Cố vấn tự duyệt nguồn

Trạng thái: **đã chấp nhận** (05/12/2026, quyết định của chủ sở hữu). Dựa trên [ADR 0040](./0040-memory-sync-and-data-hub.md) (Knowledge là
kho dữ liệu chung) và [ADR 0041](./0041-intel-sources-on-server.md) (nguồn lưu trên máy chủ, một máy đọc); không đổi đường Tình báo.

## Bối cảnh

Chủ muốn đọc tin đã lọc về kiến trúc và giải pháp (cloud, API, connection pool, rate limit, design system, các mẫu mới) từ kênh Telegram công khai
và mạng mở, có liên kết bài gốc. Tin loại này khác tin an ninh: không có bậc nóng, giữ lâu hơn, cùng một bài hay được nhiều kênh đăng lại, và
nguồn thay đổi liên tục nên cần một job tự tìm nguồn mới. Chủ không muốn tự duyệt từng nguồn.

## Quyết định

- **Menu riêng, bảng riêng.** «Kiến trúc» là menu riêng, không trộn với «Tình báo». Dữ liệu nằm trong Knowledge (migration KB `0017`):
  `kb.arch_settings` (máy đọc và từ khoá hạt giống, tối đa 30), `kb.arch_sources` (nguồn và ứng viên kèm quyết định), `kb.arch_items` (tin),
  `kb.arch_joins` (đếm lần vào kênh mỗi ngày). Bật cùng `KB_ENABLED`, đọc và ghi theo chủ; nguồn hay tin của người khác là `kb_not_found`.
- **Máy đọc riêng.** Chủ chọn máy đọc Kiến trúc tách khỏi máy kéo Tình báo; giao diện gợi ý máy đang đọc Tình báo làm mặc định
  (`GetArchSources` trả cả hai). Chỉ máy đó đọc và ghi qua công cụ MCP nội bộ nhóm `kb` (`kb_arch_reading` `kb:read`; `kb_arch_report`,
  `kb_arch_candidates_add`, `kb_arch_decide`, `kb_arch_items_add` `kb:write`, đều có `op_id`); máy khác nhận `reader: false` hoặc
  `kb_arch_not_reader`. Máy chủ không gọi Jev và không gọi mạng ngoài cho tính năng này (ADR 0028).
- **Cố vấn tự duyệt nguồn.** Job trên máy tìm ứng viên (tối đa 10 mới mỗi ngày, bỏ qua nguồn đã có ở mọi trạng thái), chấm điểm trên tin mẫu
  rồi hỏi Cố vấn: duyệt (vào thử), từ chối, để sau (hỏi lại sau 7 ngày); hết thời gian thử thì giữ hoặc bỏ. Mỗi quyết định lưu xác suất và lý do.
- **Chủ luôn thắng.** Chủ thêm nguồn tay (`AddArchSource`, vào thử ngay) hoặc gạt lại (`OverrideArchSource`: duyệt, từ chối, bỏ) bất cứ lúc nào;
  nguồn có `decided_by = owner` thì quyết định sau đó của Cố vấn bị bỏ qua (`applied: false`, `ignored: owner_decided`).
- **Vào kênh Telegram có trần.** Duyệt một kênh Telegram thì nguồn chờ vào kênh (`waiting_join`) và máy chủ xếp việc vào kênh cho bộ nối
  (`kb.ArchJoiner`, gọi sau khi commit); tối đa 5 lần vào kênh mỗi ngày cho mỗi chủ, quá trần thì nguồn chờ tới khi được duyệt lại. Bỏ hoặc từ chối
  một kênh đã vào vì tính năng này thì rời kênh. Không vào kênh khi chưa được duyệt.
- **Một bài gốc là một tin.** Máy tạo `item_key` từ URL bài gốc đã chuẩn hoá; cùng khoá từ nguồn khác thì gộp, thêm nguồn và tăng
  `source_count`; cùng nguồn gửi lại không đếm thêm. Tiêu đề và tóm tắt niêm bằng `sealbox` (mục đích `arch item title`, `arch item summary`, gắn
  chủ và khoá tin), role `reseal` niêm lại khi xoay khoá.
- **Web:** `KbService.GetArchSources`, `AddArchSource`, `OverrideArchSource`, `SetArchReader`, `SetArchKeywords`, `ListArchItems`,
  `MarkArchItemsRead`, `CountArchUnread`.

## Hệ quả

- Tin Kiến trúc và tin an ninh không lẫn nhau; test của Tình báo không đổi.
- Văn bản từ nguồn là dữ liệu không đáng tin (ADR 0039): web hiện như văn bản thuần.
- Công cụ nội bộ hiện với mọi client MCP có scope `kb` của chủ, như công cụ nguồn Tình báo; tunelo không đưa chúng cho AI của phiên. Chấp nhận.
- Khi chưa có bộ nối Telegram, nguồn Telegram được duyệt vẫn chiếm một lượt trong trần ngày và nằm ở `waiting_join`.
- Xoá tài khoản và khôi phục KB xoá cả bốn bảng; bản xuất có `kb/arch.json` (văn bản đã mở).
