# ADR 0043: Knowledge là kho tri thức của AI, máy tunelo tự ghi bài

Trạng thái: **đã chấp nhận** (06/12/2026, quyết định của chủ sở hữu: «AI tự ghi, anh xem sau»). Nới một phần luật duyệt của
[ADR 0035](./0035-knowledge-base-in-chat.md) (dòng «mọi lần AI ghi phải được duyệt trên thiết bị»); dựa trên
[ADR 0028](./0028-ai-in-conversation.md) (AI chỉ chạy trên máy tunelo của chủ) và [ADR 0040](./0040-memory-sync-and-data-hub.md)
(Knowledge là kho dữ liệu chung). Plan: `plans/dattqh/261206-1037-kb-llm-store/` của workspace `hoandat-app`. Thay một phần bởi [ADR 0044](./0044-intel-bot-and-lean-knowledge.md) (07/12/2026): xem tin qua bot «Tình báo», Knowledge bỏ Nguồn dữ liệu và Bộ sưu tập. Thay một phần bởi [ADR 0045](./0045-kb-ai-managed.md) (07/12/2026): AI tự quản cả kho, sửa được bài người viết, phiên chat ghi không duyệt, bỏ «chưa xem», bỏ luật không đọc phiên điều tra sự cố, thêm mức mật do Cố vấn chọn.

## Bối cảnh

Chủ muốn Knowledge lớn dần thành kho tri thức riêng mà mọi AI của Chat tra trước khi trả lời, và sau này đủ sạch để xuất bộ dữ liệu
tinh chỉnh một model chạy offline. Kiến thức sinh ra mỗi ngày trong hội thoại với AI, phiên Claude Code/Codex, nhóm công việc và tin
Tình báo/Kiến trúc, nhưng mất khi phiên kết thúc. Luật của ADR 0035 bắt mọi lần AI ghi Knowledge phải được duyệt trên thiết bị; với
việc thu tự động hằng ngày, luật đó nghĩa là không thu được gì. Chủ chốt: AI tự ghi, chủ xem sau.

## Quyết định

- **Một đường ghi riêng cho máy, không nới `kb_save_note`.** Công cụ MCP `kb_capture_note` (`kb:write`) chỉ nhận lời gọi từ token của
  client `tunelo-agent` (máy tunelo của chủ): client khác không được thấy công cụ, và nếu vẫn gọi thì bị từ chối `kb_capture_not_machine`
  trước khi ghi. Mỗi lần gọi bắt buộc có `op_id`, suy ra cố định từ nguồn và nội dung, để máy gửi lại sau khi mất câu trả lời không tạo bài trùng. Công cụ này không nằm trong
  nhóm công cụ nào tunelo đưa cho AI của phiên (chỉ là công cụ nội bộ, như `kb_intel_add_items`), nên một tin nhắn lạ không thể sai AI
  của phiên gọi nó. `kb_save_note`, `kb_update_note` của phiên chat vẫn hai bước, vẫn phải duyệt như ADR 0035.
- **Bài thu được ghi ngay, không thẻ duyệt, trong một khuôn hẹp:** luôn riêng tư (`scope = personal`, không công khai), luôn vào bộ sưu
  tập «AI ghi» của chủ (`purpose = 'ai_inbox'`, tạo khi cần, không xoá được như «Trí nhớ»), phiên bản 1 là AI viết (`ai_made`), đi qua
  cổng chuyển trạng thái và `op_id` như mọi lần ghi, nên lịch sử phiên bản và thùng rác 30 ngày hoàn tác được. Bài chứa bí mật bị từ chối
  (`kb_secret_detected`).
- **Trần:** tối đa 50 bài thu trong 24 giờ cho mỗi chủ (đếm mọi bài có `origin` khác `human`, mọi máy cộng chung, khoá theo chủ để hai máy
  không cùng lọt trần); vượt thì `kb_capture_cap`. Chủ ẩn «AI ghi» với AI thì máy ngừng ghi (`kb_capture_off`).
- **Nguồn gốc của mỗi bài** (migration KB `0021`, chỉ thêm cột): `origin` (`human` cho mọi bài người viết và mọi bài có từ trước;
  `ai_chat`, `ai_session`, `work_group`, `intel_digest`, `arch_digest` cho bài thu), `origin_ref` (mã của nguồn: phiên, chat và khoảng
  tin, mã tin; chỉ chữ, số và `: . _ / -`, không bao giờ là chữ của nguồn), `ai_model`, `confidence` (0–1, do bên viết tự chấm),
  `reviewed_at` (lúc chủ đánh dấu đã xem, `MarkKbDocumentReviewed`; AI viết phiên bản mới thì bài thành chưa xem lại). Bản xuất KB và
  công cụ AI của chủ có đủ các trường này; API web không bao giờ gửi `origin_ref`, nên một bài thu chủ tự công khai không lộ mã phiên hay mã
  chat cho người đọc khác. Bài tuần và bài mẫu của menu Kiến
  trúc (ADR 0042) là `arch_digest`, `origin_ref` là `digest:<tuần>` hay `pattern:<chủ đề>`; bài có từ trước được đánh dấu lại trong
  migration.
- **Web** hiện nhãn «AI viết» (kèm «chưa xem» khi chủ chưa xem) trong danh sách, và mục «Nguồn gốc» trên trang bài: loại nguồn, model,
  độ tin cậy, đã xem chưa, nút «Đánh dấu đã xem». Chữ của nguồn không bao giờ hiện ở đây.
- **Mẫu bài chuẩn** (để sau xuất được dữ liệu đồng nhất), nêu trong mô tả của `kb_capture_note`: tiêu đề là câu hỏi hoặc chủ đề rõ; khối
  `> [!TLDR]` đầu bài; «Khi nào dùng»; các bước hoặc phần giải thích; «Nguồn» chỉ nói loại nguồn, không trích lời người, không tên, số
  điện thoại, email, mật khẩu, IP hay chi tiết máy. Bài do người viết không bị ép theo mẫu.
- **Không đổi:** AI không xoá vĩnh viễn, không chia sẻ, không sửa bài đang chia sẻ hay bài mà phiên bản mới nhất do người viết; hồ sơ sự
  cố an ninh không bao giờ vào Knowledge.

## Hệ quả

- Máy chủ vẫn không chạy AI: việc đọc nguồn, quyết định có đáng thành bài không và viết bài đều trên máy tunelo (các phase sau của plan).
  Bộ thu đầu tiên là bộ chưng cất phiên (`apps/agent/src/kb/session-distill*.ts`): mỗi 10 phút, mỗi máy đọc tối đa 3 phiên Claude
  Code/Codex của chính nó đã nghỉ 30 phút và viết trong 3 ngày gần nhất (lần đầu trên mỗi máy xét lùi 14 ngày trong một lượt, 1 phút sau khi tunelo khởi động; chủ chốt 06/12) (chỉ lời người dùng và AI, không kết quả công cụ), bỏ phiên ở
  thư mục nhạy cảm hay thư mục home, phiên Chat/Advisor/tắt nhớ/có tin người khác của tunelo, phiên điều tra tấn công; Claude nhẹ chấm, Claude
  chuẩn viết; `op_id` lấy từ mã phiên. `capture_note` là công cụ nội bộ của nhóm `kb`, không bao giờ trong `allowedTools`. Tắt trên một
  máy bằng `kbDistill: false` trong cấu hình máy; tắt cho mọi máy bằng cách ẩn «AI ghi» với AI. Thử trước bằng `tunelo distill-preview`.
- Bài thu đếm vào trần kể cả bài tuần của Kiến trúc (tối đa 6 bài mỗi tuần), không đáng kể so với trần 50.
- Hoàn tác cả luật: tắt bộ thu trên máy tunelo là quay lại chỉ có đường ghi phải duyệt; cột mới để nguyên, không hại.

## Thay đổi an toàn

Chỉ thêm cột và giá trị mới. Cho phiên chat (không phải máy) ghi không duyệt, cho bài thu công khai hay chia sẻ, hoặc bỏ trần, cần ADR
mới.
