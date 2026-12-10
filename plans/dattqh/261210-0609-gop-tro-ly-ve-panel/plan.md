---
title: "Gộp trợ lý trả lời về panel AI"
description: "Soạn nháp trả lời chỉ còn ở panel AI qua tool; gỡ thẻ tự phân tích, việc còn mở, nhắc nhở, mẫu giọng, gợi ý vai trò và chip phụ"
status: completed
priority: P1
effort: "L"
tags: [chat-next, ai-panel, reply-assistant, cleanup]
created: 2026-12-10
---

# Gộp trợ lý trả lời về panel AI

## Overview

Soạn tin trả lời đang có hai hệ: thẻ «Trợ lý trả lời» tự phân tích tin Telegram (ADR 0032/0033/0034) và panel AI hỏi tự do (ADR 0028). Nháp của panel chỉ dựa vào việc model tự viết khối `> `; ngày 10/12 model nói "bản nháp ở trên" khi không viết nháp nào. Kế hoạch này đưa nháp qua một tool để nút «Đưa vào ô soạn tin» chỉ hiện khi có nháp thật, cho panel đọc hồ sơ người qua tool, rồi gỡ toàn bộ hệ phân tích.

Khung việc và lý do chọn: [brainstorm](../reports/brainstorm-261210-1201-gop-tro-ly-ve-panel.md).

## Quyết định của chủ sở hữu (10/12/2026)

| Mục | Quyết định |
|---|---|
| Nơi soạn nháp | Chỉ panel AI; nháp qua tool |
| Thẻ tự phân tích, giới hạn lượt/ngày, phân tích kỹ, «Hỏi trên máy» | Bỏ |
| Chip Tóm tắt / Dịch / Giải thích / Soạn trả lời, chip Localman | Bỏ hết |
| Việc còn mở, nhắc nhở | Bỏ cùng thẻ |
| Hồ sơ người, giấu tên với AI | Giữ; panel đọc qua tool |
| Mẫu giọng, gợi ý vai trò | Bỏ |
| Dữ liệu phân tích cũ trên prod | Sao lưu rồi xoá bảng |

Tự quyết: giữ menu «Hỏi AI» (một tin) và thanh chọn (nhiều tin) vì không trùng nhau; giữ lời dặn theo chat, quyền trợ lý (ADR 0038), Knowledge, trí nhớ, luật chặn Zalo và chat ẩn.

## Non-goals

Observatory, metric, intel; cách gửi tin có thẻ duyệt (`chat_send_message`); chuyển đổi model; dịch chữ mới sang en/zh-CN ngoài mức để build và kiểm chữ chạy được.

## Phases

| # | Phase | Status | Phụ thuộc |
|---|-------|--------|-----------|
| 1 | [Tool nháp và tool đọc hồ sơ](./phase-01-tool-nhap-va-ho-so.md) | Done (deploy 10/12) | — |
| 2 | [Panel gọn: thẻ nháp, bỏ chip](./phase-02-panel-gon-chip.md) | Done (deploy 10/12) | 1 |
| 3 | [Gỡ thẻ phân tích trên web](./phase-03-go-the-tren-web.md) | Done (deploy 10/12) | 2 |
| 4 | [Gỡ phân tích ở agent, server, proto, DB](./phase-04-go-phan-tich-agent-server.md) | Done (tunelo 3.94.0; migration xoá bảng dời sang phase 5, sau sao lưu) | 3 |
| 5 | [Sao lưu, deploy, ADR và docs](./phase-05-sao-luu-deploy-docs.md) | Done (deploy 10/12, migration 0117) | 4 |

Phase 1–2 tự đứng được: đã sửa lỗi nháp ảo ngay cả khi phase 3–5 chưa làm. Có thể deploy sau phase 2 rồi mới gỡ.

## Thứ tự deploy

1. Phát hành tunelo có `chat_draft_reply` (phase 1), nâng pin trong install scripts.
2. Web và server (phase 2–4) qua `tools/deploy-prod.sh chat-next`, sau khi CI xanh.
3. Migration xoá bảng chỉ chạy sau khi bản sao lưu đã kiểm (phase 5).

## Success Criteria

- [ ] Hỏi soạn trả lời trong panel trên chat.hoandat.com (chat Telegram thật) luôn ra thẻ nháp có nút «Đưa vào ô soạn tin»; câu trả lời không có nháp thì không có nút.
- [ ] Panel đọc được hồ sơ người của chat, tên bị giấu vẫn bị giấu.
- [ ] Không còn thẻ «Trợ lý trả lời», cài đặt lượt/ngày, chip phụ, nhắc nhở việc còn mở.
- [ ] `pnpm lint`, `pnpm typecheck`, test của gói liên quan và `go test ./internal/...` xanh; CI xanh trên `main`.
- [ ] Bản sao lưu các bảng bị xoá có trên server và đã thử đọc lại; migration xoá bảng chạy xong.
- [ ] ADR mới thay phần thẻ của 0032/0033/0034; docs index, deployment guide, data inventory khớp code.

## Rủi ro chính

- `ToolCallItem.input` có thể bị rút gọn khi dài: phase 1 kiểm trần trước khi web dựa vào input.
- Máy chạy tunelo cũ chưa có tool: lời dặn trong `chatContext` phải chọn theo phiên bản máy.
- `read-only-turn.ts`, `run-deadline.ts` đang được metrics và intel dùng: phải chuyển chỗ trước khi xoá thư mục `reply-assistant`.
- Tóm tắt do AI viết trong hồ sơ (`ai_summary`, `ai_topics`) đứng yên sau khi gỡ: hiển thị như chữ chỉ đọc, chủ sở hữu sửa tay nếu cần.

<!-- slug: gop-tro-ly-ve-panel -->
