---
title: "Phase 4: Gỡ phân tích ở agent, server, proto, DB"
status: done
priority: P2
effort: "L"
dependencies: [3]
---

# Phase 4: Gỡ phân tích ở agent, server, proto, DB

## Overview

Gỡ đường chạy phân tích trên máy, các RPC và bảng của thẻ, việc còn mở, nhắc nhở, mẫu giọng và gợi ý vai trò. Giữ hồ sơ người, giấu tên và lời dặn theo chat.

## Requirements

- [ ] Agent không còn xử lý `ChatAnalyze`; `read-only-turn.ts` và `run-deadline.ts` chuyển sang chỗ dùng chung trước khi xoá thư mục.
- [ ] Proto chỉ còn 6 RPC: `ListContactProfiles`, `UpsertContactProfile`, `DeleteContactProfile`, `Get/Set/ListChatAiSettings`; code sinh được tạo lại, không sửa tay.
- [ ] Server không còn chạy nhắc nhở; `replylock`, xuất dữ liệu riêng tư (`privacy/export_reply_assistant.go`) và xoá dữ liệu (`privacy/deletion.go`) khớp bảng còn lại.
- [ ] Migration mới xoá bảng: `chat_reply_analyses`, `reply_analysis_runs`, `reply_run_contexts`, `reply_cap_warnings`, `contact_role_suggestions`, `reply_draft_outcomes`, `contact_open_items`; xoá cột `advisor_profiles.reply_*` nếu không còn dùng. Không sửa migration cũ.

## Files

Agent:
- Move: `apps/agent/src/reply-assistant/read-only-turn.ts`, `run-deadline.ts` → thư mục dùng chung (vd `apps/agent/src/read-only/`); sửa import ở `metrics-analysis/metrics-analysis-service.ts`, `intel-triage/intel-triage-service.ts`, `providers/read-only-runners.ts`
- Delete: phần còn lại của `apps/agent/src/reply-assistant/` sau khi kiểm `name-marks.ts`, `reply-machine-api.ts`, `run-lanes.ts` có ai khác dùng không
- Modify: `apps/agent/src/machine.ts`, `apps/agent/src/link/connection.ts`, `machine-api.ts` (cờ heartbeat)
- Delete: `apps/agent/test/reply-assistant/` (trừ test chuyển theo tệp dùng chung)

Proto:
- Modify: `proto/app/v1/reply_assistant.proto`, `proto/app/v1/machines.proto` (`BeginChatAnalysis`, `PutChatAnalysis`, `PutContactSuggestions`; kiểm `SetChatInboxLevel` trước), `proto/remote/v1/remote.proto` (khối ChatAnalyze), `proto/app/v1/updates.proto` (`UpdateChatAnalysis`: giữ nếu còn dùng để báo đổi lời dặn, không thì đổi tên/bỏ)
- Regenerate: `server/gen/`, `packages/proto-ts/src/gen/`

Server:
- Delete: `server/internal/replyassist/` `analyses.go`, `findings.go`, `found_items.go`, `reading.go`, `run_texts.go`, `run_contexts.go`, `runs.go`, `outcomes.go`, `settings.go`, `reminders*.go`, `people.go`, `candidates.go` và test tương ứng
- Modify: `service.go`, `wire.go`, `rules.go` (bỏ `usage`/cap), `chat_settings.go` (bỏ trường trigger/model), `server/internal/api/api.go` (bỏ `NewReminders`), `server/internal/rpc/handler.go`, `server/internal/machineapi/reply_analysis.go` (xoá), `server/internal/replylock/`
- Create: `server/migrations/NNNN_drop_reply_analysis.sql`
- Deploy: bỏ route nginx `PutChatAnalysis` trong `deploy/`

## Implementation Steps

1. Agent: chuyển hai tệp dùng chung, chạy test metrics và intel, rồi xoá phần phân tích.
2. Proto: bỏ RPC và message; tạo lại code; sửa lỗi build ở server và web.
3. Server: xoá theo danh sách, giữ `profiles.go`, `profile_input.go`, `mentions.go`, `texts.go`, `chat_settings.go`, `errors.go`.
4. Viết migration xoá bảng và trigger liên quan (trigger xoá user/rời chat trong `0087` chỉ còn phần của `contact_profiles`). Chưa chạy trên prod ở phase này.
5. Chạy `go test ./internal/...` và test agent liên quan.

## Success Criteria

- `go build ./...`, `go test ./internal/...` xanh; `pnpm --filter agent typecheck test` xanh.
- `grep -rn "ChatAnalysis\|open_items\|reply_draft_outcomes" server apps proto` chỉ còn trong migration cũ.

## Risks

- Migration xoá bảng không đảo ngược được: chỉ chạy sau khi sao lưu ở phase 5.
- Máy chạy tunelo cũ có thể vẫn gọi `PutChatAnalysis`: server trả lỗi rõ ràng (unimplemented), không làm hỏng kết nối máy.

## Kết quả (10/12/2026)

- Agent: `src/reply-assistant/` xoá; `read-only-turn.ts`, `run-deadline.ts` sang `src/read-only/` cùng `json-answer.ts` (kiểm JSON, hỏi lại) và `claude-signed-in.ts` (cờ `work_credentials` của heartbeat). Tunelo 3.94.0.
- Proto: `ReplyAssistantService` còn 6 RPC; `ChatAiSettings` chỉ còn lời dặn; `machines.proto` bỏ 3 RPC phân tích; `remote.proto` giữ chỗ số 210–213. `UpdateChatAnalysis` giữ làm gợi ý đổi lời dặn. `buf.yaml` thêm các tệp vào `ignore_only`.
- Server: còn `profiles`, `profile_input`, `chat_settings`, `ai_access` (luật ai được nêu tên), `ai_profiles`, `texts`, `wire`, `errors`, `service`. `mentions.go`, `rules.go`, `open_items.go` cũng xoá vì chỉ phân tích dùng. Bỏ vòng nhắc nhở và dọn ngữ cảnh trong `api.go`.
- Giữ tới phase 5 (bảng còn dữ liệu): `privacy/export_reply_assistant.go`, `privacy/deletion.go`, `replylock`, location nginx `PutChatAnalysis` (đổi conf nginx là bước root riêng). Migration xoá bảng KHÔNG viết ở phase này: migration tự chạy khi deploy nên phải sau sao lưu.
