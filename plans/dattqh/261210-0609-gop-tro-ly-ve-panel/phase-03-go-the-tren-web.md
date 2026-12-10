---
title: "Phase 3: Gỡ thẻ phân tích trên web"
status: todo
priority: P2
effort: "M"
dependencies: [2]
---

# Phase 3: Gỡ thẻ phân tích trên web

## Overview

Web thôi gọi mọi RPC của phân tích, việc còn mở, mẫu giọng và gợi ý vai trò. Giữ UI hồ sơ người và lời dặn theo chat.

## Requirements

- [ ] Không còn thẻ «Trợ lý trả lời», dòng "N nháp" ở đầu panel, «Hỏi trên máy», cài đặt lượt/ngày và phân tích kỹ.
- [ ] Lời dặn theo chat vẫn sửa được; bỏ lựa chọn trigger/model của thẻ trong form.
- [ ] Hồ sơ người vẫn xem, thêm, sửa, xoá được; bỏ gợi ý vai trò; `ai_summary`/`ai_topics` hiển thị chỉ đọc.

## Files

Xoá:
- `apps/web/src/messaging/ui/reply-assistant-card.tsx`, `reply-assistant-bar.tsx`, `reply-assistant-trigger.tsx`, `reply-assistant-runner.tsx`, `reply-analysis-parts.tsx`, `reply-status.tsx`, `reply-repo-context.tsx`, `use-reply-panel.ts`, `use-reply-assistant.ts`, `reply-assistant.css`
- `apps/web/src/messaging/data/reply-analysis.ts`, `reply-analyses-store.ts`, `reply-run.ts`, `reply-outcome.ts`, `reply-draft-source.ts`
- `apps/web/src/settings/reply-settings-card.tsx`, `apps/web/src/messaging/ui/contact-suggestions.tsx`
- `apps/web/test/reply-assistant/` các test chỉ của thẻ (giữ test hồ sơ, lời dặn)

Sửa:
- `apps/web/src/messaging/ui/ai-panel.tsx` (bỏ import thẻ, `forgetDraft`, `offerContext`, `askOnMachine`)
- `apps/web/src/messaging/ui/chat-screen.tsx` (bỏ lazy trigger, dòng ~55, 287)
- `apps/web/src/messaging/data/reply-assistant-client.ts`, `reply-assistant-api.ts` (chỉ còn hồ sơ và lời dặn)
- `apps/web/src/messaging/ui/chat-ai-form.tsx` (bỏ `TRIGGERS`/`MODELS`)
- `apps/web/src/settings/assistant-settings.tsx`, `settings-extra.tsx`, `apps/web/src/messaging/ui/ui-context.tsx`, `use-work-machine.ts`
- `apps/web/src/machines/agent-version.ts` (bỏ `AGENT_REPLY_ASSISTANT`)
- `apps/web/src/messaging/ui/reply-copy-{vi,en,zh-CN}.ts` (giữ phần hồ sơ; cân nhắc đổi tên tệp nếu chỉ còn hồ sơ)

## Implementation Steps

1. Gỡ từ ngoài vào: trigger trong `chat-screen.tsx` và panel trước, rồi tới thành phần, rồi data.
2. Thu gọn client RPC về 6 RPC còn giữ (hồ sơ và lời dặn).
3. Xoá chữ không còn dùng ở cả ba ngôn ngữ; chạy `pnpm check:forbidden`.
4. Chạy typecheck để tìm import thừa; xoá test chỉ của thẻ.

## Success Criteria

- `pnpm --filter web lint typecheck test` xanh; `grep -r "reply-assistant-card\|useReplyPanel\|ReplyAnalysis" apps/web/src` không còn kết quả.
- Mở chat Telegram: panel không còn dòng nháp của thẻ; trang hồ sơ người vẫn dùng được.
