---
title: "Phase 2: Panel gọn — thẻ nháp, bỏ chip"
status: todo
priority: P1
effort: "M"
dependencies: [1]
---

# Phase 2: Panel gọn — thẻ nháp, bỏ chip

## Overview

Panel vẽ mỗi lần gọi `chat_draft_reply` thành một thẻ nháp có nút «Đưa vào ô soạn tin». Bỏ nút đó khỏi các khối chữ thường, bỏ chip phụ, và đổi lời dặn trong `chatContext` sang dùng tool.

## Requirements

- [ ] Thẻ nháp hiện ngay trong luồng trả lời, ở vị trí tool call; nhiều nháp thì nhiều thẻ.
- [ ] Nút «Đưa vào ô soạn tin» chỉ còn trên thẻ nháp (máy có tool). Máy tunelo cũ vẫn dùng cách khối `> ` hiện tại cho tới khi cập nhật.
- [ ] Lời dặn: máy có tool thì "khi soạn tin trả lời cho người dùng gửi, luôn gọi `chat_draft_reply`, không chỉ mô tả nháp bằng chữ"; máy cũ giữ lời dặn khối trích dẫn.
- [ ] Bỏ `CHIPS` (Soạn trả lời / Tóm tắt / Dịch / Giải thích) và `LOCALMAN_CHIPS`.
- [ ] Zalo: lời dặn vẫn bảo người dùng bấm «Đưa vào ô soạn tin» trên thẻ nháp.

## Files

- Modify: `apps/web/src/machines/cards/tool-step.ts`, `apps/web/src/machines/cards/tool-run.tsx` (nhận diện `chat_draft_reply` theo tên, như `isLocalmanSend`)
- Create: `apps/web/src/machines/cards/draft-reply-card.tsx`
- Modify: `apps/web/src/machines/session-chat.tsx` (điều kiện `UseTextButton`, khoảng dòng 130–152 và 1151–1156)
- Modify: `apps/web/src/messaging/ui/use-chat-ai.ts` (`chatContext` theo phiên bản máy)
- Modify: `apps/web/src/messaging/ui/ai-panel.tsx` (bỏ chip, xử lý chip, `offerText` theo thẻ nháp)
- Modify/Delete: `apps/web/src/messaging/ui/ai-plain-text.ts` (`draftText` chỉ còn cho máy cũ), `ai-localman-hints.ts` (xoá)
- Modify: `apps/web/src/messaging/copy/{vi,en,zh-CN}-screens.ts` (bỏ chữ chip; chữ mới của thẻ nháp)
- Tests: `apps/web/test/ai-panel.test.tsx` (bỏ test chip dòng ~91, 211–247, 578–603; thêm test thẻ nháp)

## Implementation Steps

1. Thẻ nháp: đọc nguyên văn từ tool call (hoặc kết quả, theo cách chọn ở phase 1); nút «Đưa vào ô soạn tin» gọi `putInComposer` sẵn có.
2. `session-chat.tsx`: khi phiên là phiên chat và máy có `AGENT_CHAT_DRAFT`, không gắn `UseTextButton` vào khối chữ.
3. `chatContext(chat, title, instructions, hasDraftTool)`: chọn dòng lời dặn theo cờ.
4. Xoá chip và Localman hints, cùng chữ và test của chúng. Kiểm `pnpm check:forbidden` và `check:brand`.
5. Test: thẻ nháp hiện khi có tool call; khối chữ không có nút; máy cũ vẫn có nút trên khối trích dẫn; lời dặn đúng theo phiên bản.

## Success Criteria

- `pnpm --filter web lint typecheck test` phần liên quan xanh.
- Trên prod (sau deploy): hỏi "soạn trả lời" ra thẻ nháp; hỏi câu khác không có nút.
