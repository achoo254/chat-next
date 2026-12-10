---
title: "Phase 1: Tool nháp và tool đọc hồ sơ"
status: todo
priority: P1
effort: "M"
dependencies: []
---

# Phase 1: Tool nháp và tool đọc hồ sơ

## Overview

Cho AI của panel hai tool mới: `chat_draft_reply` để đưa một bản nháp trả lời có cấu trúc, và tool đọc hồ sơ người của chat. Nháp trở thành một tool call mà web vẽ được thành thẻ, nên không còn chuyện AI nói có nháp mà không có.

## Requirements

- [ ] `chat_draft_reply {chat_id, text}` là tool cục bộ của nhóm `chat`, không cần duyệt, không gửi gì đi; trả về xác nhận ngắn.
- [ ] Nhận nhiều nháp trong một lượt (mỗi lần gọi một nháp).
- [ ] Tool đọc hồ sơ trả hồ sơ của những người trong chat, đã áp giấu tên (ADR 0034) như khi thẻ phân tích đọc; chỉ đọc, nằm trong phạm vi chỉ đọc.
- [ ] Web nhận được nguyên văn nháp (không bị rút gọn).

## Files

- Modify: `apps/agent/src/mcp/groups.ts` (nhóm `chat`, `localTools`, `allowedTools`)
- Create: `apps/agent/src/mcp/chat-draft-tools.ts` (theo mẫu `session-search-tools.ts`, `chat-file-tools.ts`)
- Modify: `apps/agent/src/mcp/read-only-scope.ts` (thêm tool chỉ đọc)
- Modify: `server/internal/chatmcp/tools_contacts.go` (tool đọc hồ sơ, dùng lại `replyassist` profiles + `mentions.go` giấu tên)
- Modify: `apps/agent/src/providers/claude/message-mapper.ts` và mapper của Antigravity/ACP nếu tên tool khác
- Modify: `apps/web/src/machines/agent-version.ts` (hằng `AGENT_CHAT_DRAFT` theo phiên bản tunelo phát hành)
- Tests: `apps/agent/test/mcp/`, `server/internal/chatmcp/*_test.go`

## Implementation Steps

1. Kiểm trần độ dài `ToolCallItem.input` trên đường agent → web (proto ghi "shortened when large"). Nếu có rút gọn: tool trả nguyên văn nháp trong kết quả và web đọc kết quả đầy đủ qua `resultId`, hoặc tool call của `chat_draft_reply` được miễn rút gọn. Chọn cách ít đụng proto nhất và ghi lý do trong commit.
2. Viết `chat-draft-tools.ts`: kiểm `chat_id` trùng chat của phiên (`chat-fence`), kiểm `text` không rỗng và giới hạn độ dài như tin Telegram; trả "Đã đưa nháp lên panel".
3. Đăng ký trong nhóm `chat` khi phiên gắn với một chat (`session.ticketed`), giống `chat_send_file`.
4. Thêm tool đọc hồ sơ phía Chat server: lấy hồ sơ của người tham gia chat, áp giấu tên và ẩn phần lấy từ chat đang ẩn với AI (cùng luật `rules.go`, `mentions.go`). Không trả `ai_summary` của hồ sơ bị giữ lại (withheld).
5. Bump phiên bản tunelo, cập nhật hằng gate.
6. Test: tool từ chối `chat_id` khác chat của phiên; nháp rỗng bị từ chối; tool hồ sơ giấu đúng tên bị đánh dấu và không lộ chat ẩn.

## Success Criteria

- `pnpm --filter agent test` phần mcp xanh; `go test ./internal/chatmcp/...` xanh.
- Một phiên Claude thử gọi `chat_draft_reply` thấy tool call với nguyên văn nháp trong transcript web.

## Risks

- Tool hồ sơ là đường mới cho AI đọc dữ liệu riêng tư: phải qua cùng cổng quyền ADR 0038 (chat ẩn, Zalo) như các tool `chat_*` khác.
