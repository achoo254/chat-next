# ADR 0046: Nháp trả lời chỉ còn ở panel AI, qua tool

Trạng thái: **đã chấp nhận** (10/12/2026, quyết định của chủ sở hữu). Thay phần thẻ «Trợ lý trả lời» của
[ADR 0032](./0032-reply-assistant-contact-profiles.md), [ADR 0033](./0033-contact-profile-versions.md) và
[ADR 0034](./0034-name-marks.md); giữ hồ sơ người, giấu tên và lời dặn theo chat. Plan: `plans/dattqh/261210-0609-gop-tro-ly-ve-panel/`.

## Bối cảnh

Soạn tin trả lời có hai hệ: thẻ «Trợ lý trả lời» do máy tự phân tích tin Telegram, và panel AI hỏi tự do
([ADR 0028](./0028-ai-in-conversation.md)). Nháp của panel chỉ là khối trích dẫn `> ` mà model được dặn viết. Ngày 10/12 model trả lời
"bản nháp ở trên là bản đầy đủ" khi chưa viết nháp nào: lời dặn không giữ được. Hai hệ còn chuyển bối cảnh qua lại («Hỏi trên máy»,
«Dùng cho thẻ gợi ý»), và phần phân tích tốn nhiều code nhất ở server và agent.

## Quyết định

- **Nháp là một tool call.** Phiên AI của một chat có `chat_draft_reply {text}` (tunelo 3.93.0+, tool cục bộ, không duyệt, không gửi gì).
  Panel vẽ mỗi lần gọi thành thẻ «Nháp trả lời» có «Đưa vào ô soạn tin»; nội dung lấy từ chính tool call, tunelo gửi nguyên văn (không cắt
  ở 2.000 ký tự như input khác). Lời dặn đầu phiên trên máy có tool bảo AI luôn gọi tool, chưa gọi thì chưa có nháp.
- **Chữ thường chỉ đưa được khi có khối nháp.** Câu trả lời chữ chỉ còn nút «Đưa vào ô soạn tin» khi nó có khối trích dẫn `> `: máy cũ và
  phiên mở trước khi máy cập nhật vẫn dùng được, còn câu trả lời không có nháp, hay chỉ chép lại nháp đã có thẻ, thì không có nút.
- **Panel đọc hồ sơ người qua tool.** `chat_get_contact_profiles {chat_id}` (Chat server, `chat:read`) trả hồ sơ của người trong chat: mọi
  phần chủ viết, phần tóm tắt AI chỉ khi AI làm việc trên chat đó được đọc (`withheldForAI`), tên đã hiện; chat ẩn với AI bị từ chối như mọi tool.
- **Bỏ chip phụ** của tin đang hỏi (Soạn trả lời, Tóm tắt, Dịch, Giải thích, Chạy/Lưu bằng Localman): người dùng tự hỏi bằng lời.
- **Gỡ thẻ phân tích** (theo plan, sau bước trên): thẻ, giới hạn lượt/ngày, phân tích kỹ, «Hỏi trên máy», việc còn mở và nhắc nhở, mẫu
  giọng, gợi ý vai trò; sao lưu rồi xoá bảng của chúng. Phần tóm tắt AI trong hồ sơ thôi được cập nhật, chủ sửa tay khi cần.

## Hệ quả

- Mở chat không còn nháp tự động; muốn có nháp thì hỏi trong panel.
- Một nháp không thể "có" mà không có thẻ: nút đi theo tool call, không theo lời model.
- Ít code hơn sau khi gỡ thẻ: server `replyassist` chỉ còn hồ sơ, lời dặn và luật đọc cho AI.
- Gỡ ở tunelo 3.94.0: máy không còn nhận `ChatAnalyze`/`ContactSuggest` (số trường giữ chỗ trong `remote.proto`), server bỏ
  `BeginChatAnalysis`, `PutChatAnalysis`, `PutContactSuggestions` và các RPC thẻ, việc còn mở, gợi ý, cài đặt lượt (trả `unimplemented`
  cho tunelo cũ). `ChatAiSettings` chỉ còn lời dặn. `HeartbeatRequest.work_credentials` giờ báo máy có tài khoản Claude đăng nhập. Bảng dữ
  liệu cũ còn nguyên tới bước sao lưu rồi xoá; xuất dữ liệu riêng tư vẫn gồm chúng tới lúc đó.
