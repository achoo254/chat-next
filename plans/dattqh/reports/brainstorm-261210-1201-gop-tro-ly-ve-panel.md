# Gộp trợ lý trả lời về panel AI (brainstorm 10/12/2026)

## Bối cảnh

Soạn tin trả lời đang có hai hệ song song:

- Thẻ «Trợ lý trả lời» (ADR 0032, 0033, 0034): máy tự phân tích tin Telegram mới, trả JSON (ai hỏi, cần gì, ẩn ý, bối cảnh, 2–3 nháp). Server `server/internal/replyassist/` ~9.000 dòng (4.600 test), agent `apps/agent/src/reply-assistant/` ~1.700 dòng, web ~10 tệp `reply-*`, chữ UI 3 ngôn ngữ, giới hạn lượt/ngày và phân tích kỹ (Opus).
- Panel AI (ADR 0028): hỏi tự do; nháp chỉ dựa vào việc model viết khối `> ` (`use-chat-ai.ts` `chatContext`, `ai-plain-text.ts`).

Sự cố 10/12: model Sonnet trong panel chỉ nghĩ ý chính, gọi Advisor "sau khi soạn bản nháp", rồi trả lời "Bản nháp ở trên là bản đầy đủ" khi không có nháp nào. Lời dặn về khối trích dẫn không giữ được.

Vòng chuyển bối cảnh repo: thẻ tạo prompt → «Hỏi trên máy» → panel trả lời → «Dùng cho thẻ gợi ý» → thẻ phân tích lại.

## Quyết định của chủ sở hữu

1. Gộp về panel làm nơi duy nhất soạn nháp.
2. Bỏ hết chip phụ: Tóm tắt / Dịch / Giải thích trên tin trích dẫn, và chip Localman Chạy/Lưu.

## Khung việc

- **Outcome:** soạn tin trả lời chỉ còn ở panel; nháp đi qua tool (vd `chat_draft_reply`) nên nút «Đưa vào ô soạn tin» chỉ hiện khi có nháp thật; bỏ thẻ tự phân tích, giới hạn lượt/ngày, vòng chuyển prompt sang repo và chip phụ; một đường hỏi AI về tin.
- **Constraints:** giữ quyền trợ lý (ADR 0038), lời dặn, Knowledge, trí nhớ, luật chặn Zalo và chat ẩn với AI; hồ sơ người và mẫu giọng đến panel qua tool đọc; sao lưu DB trước khi gỡ bảng server; deploy tunelo (agent) trước rồi chat-next; việc mới chỉ cần tiếng Việt.
- **Non-goals:** Observatory, metric, intel; cách gửi tin có thẻ duyệt; chuyển đổi model.
- **Acceptance:** hỏi soạn trả lời trong panel luôn ra thẻ nháp có nút «Đưa vào ô soạn tin»; không còn thẻ phân tích và cài đặt lượt/ngày; lint, typecheck, test của gói liên quan xanh, CI xanh; kiểm trên chat.hoandat.com với chat Telegram thật.

## Trade-offs

- Gộp về panel (chọn): giả định chủ không cần nháp sẵn khi mở chat; hỏng trước khi chủ vẫn đọc thẻ đều đặn. Mất tính năng nháp tự động.
- Giữ thẻ, panel chỉ hỏi đáp: giữ phần server/agent nặng nhất; vẫn phải chuyển qua lại giữa thẻ và panel.
- Chỉ vá lời dặn: dựa vào model tự giác, lỗi 10/12 có thể lặp lại.

## Câu hỏi còn mở (lập kế hoạch tự tra)

- Việc còn mở và nhắc nhở (`reminders*.go`, `open_items.go`) có dùng ngoài thẻ không: giữ hay bỏ.
- Hồ sơ người: giữ UI sửa hồ sơ ở Thông tin chat, chỉ đổi đường dữ liệu tới AI.
- Worktree `chat-next-wt-reply-assistant` (HEAD 30/11) còn việc dở không.
- Dữ liệu phân tích cũ trên prod: sao lưu rồi xoá bảng, hay để lại.
