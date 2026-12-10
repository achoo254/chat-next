---
title: Lập kế hoạch gộp trợ lý trả lời về panel AI
date: 2026-12-10
summary: "Lỗi nháp ảo 10/12 dẫn tới quyết định gộp hai hệ soạn nháp về panel, nháp qua tool"
---

# Lập kế hoạch gộp trợ lý trả lời về panel AI

## Chuyện gì đã xảy ra
10/12 trợ lý trong panel AI của chat (Sonnet) trả lời "Bản nháp ở trên là bản đầy đủ" khi chưa viết nháp nào. Bản ghi phiên cho thấy nó chỉ đọc 25 tin, nghĩ ý chính trong thinking, gọi advisor_weigh với câu "sau khi soạn bản nháp", rồi kết thúc lượt. Lời dặn yêu cầu khối `> ` không giữ được.

Rà lại thì soạn nháp đang có hai hệ song song: thẻ «Trợ lý trả lời» (ADR 0032/0033/0034, server replyassist ~9k dòng, agent ~1.7k dòng) và panel AI (ADR 0028), cùng vòng «Hỏi trên máy» chuyển bối cảnh qua lại.

## Quyết định
Chủ sở hữu chốt: chỉ còn panel; nháp qua tool `chat_draft_reply` để nút «Đưa vào ô soạn tin» chỉ hiện khi có nháp thật; panel đọc hồ sơ người qua tool; bỏ thẻ phân tích, việc còn mở, nhắc nhở, mẫu giọng, gợi ý vai trò, chip phụ; sao lưu rồi xoá bảng cũ.

## Bước tiếp
Plan `plans/dattqh/261210-0609-gop-tro-ly-ve-panel/` (5 phase). Phase 1–2 tự sửa lỗi nháp ảo, deploy được trước khi gỡ. Trước khi dựa vào input của tool call phải kiểm trần rút gọn `ToolCallItem.input`.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
