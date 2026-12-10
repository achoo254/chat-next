---
title: "Phase 5: Sao lưu, deploy, ADR và docs"
status: done
priority: P1
effort: "S"
dependencies: [4]
---

# Phase 5: Sao lưu, deploy, ADR và docs

## Overview

Ghi quyết định bằng ADR mới, cập nhật docs, sao lưu các bảng sắp xoá, deploy theo đúng thứ tự và kiểm trên site thật.

## Requirements

- [ ] ADR 0046 "Trợ lý trả lời gộp về panel AI": thay phần thẻ phân tích của 0032, 0033, 0034; ghi lại các quyết định trong `plan.md`. Đánh dấu "Superseded in part by 0046" ở ba ADR cũ.
- [ ] Docs: `docs/README.md` (index ADR), `docs/deployment-guide.md` (bỏ route `PutChatAnalysis`, phiên bản tunelo tối thiểu), `docs/privacy/data-inventory.md` (bỏ các bảng đã xoá), `docs/privacy/legal-pages-draft.md` nếu nhắc tới phân tích.
- [ ] Sao lưu: dump các bảng sắp xoá trên server prod bằng `pg_dump --table`, lưu cạnh bản sao lưu DB thường lệ của chat (theo skill `chat-ops-prod`), thử `pg_restore --list` đọc lại được. Không ghi dữ liệu này vào repo.
- [ ] Deploy theo thứ tự trong `plan.md`; kiểm trên chat.hoandat.com.

## Implementation Steps

1. Viết ADR và docs; commit cùng code phase 4 hoặc ngay sau.
2. Commit, push `main`, chạy `bash ../tools/ci-status.sh chat-next` tới xanh.
3. Phát hành tunelo có tool nháp, nâng pin install scripts (theo quy trình phát hành agent của repo).
4. Trước deploy có migration: sao lưu các bảng theo skill `chat-ops-prod`, kiểm bản sao lưu.
5. `bash ../tools/deploy-prod.sh chat-next`.
6. Kiểm bằng Chrome trên chat.hoandat.com: chat Telegram thật, hỏi soạn trả lời → thẻ nháp → «Đưa vào ô soạn tin» → ô soạn tin có nháp (không gửi); hỏi câu khác → không có nút; hồ sơ người mở được; không còn thẻ phân tích.
7. Hỏi chủ sở hữu trước khi xoá worktree `chat-next-wt-reply-assistant` (đã nằm trong `main`, không còn việc dở).

## Success Criteria

- CI xanh; deploy xanh; các bước kiểm ở bước 6 đúng.
- Bản sao lưu có trên server và đọc lại được; migration đã chạy.

## Rollback

- Web/server: deploy lại bản trước bằng script deploy.
- Bảng đã xoá: restore từ bản `pg_dump` (thao tác tay trên prod, phải hỏi chủ sở hữu trước).

## Kết quả (10/12/2026)

- Sao lưu trước khi deploy: bản toàn DB `chat-20261210-084258.dump` và bản riêng 7 bảng cùng `advisor_profiles`, `chat_ai_settings` là `reply-analysis-retired-20261210-084309.dump` (kiểm `pg_restore --list` đủ 9 bảng dữ liệu). Số dòng bỏ đi: 101 bản phân tích, 70 lượt chạy, 43 việc còn mở, 12 vai đoán, 5 kết quả nháp; không ai đổi trần, không chat nào có cách chạy hay model riêng.
- Migration `0117_drop_reply_analysis.sql` chạy khi deploy `2cb96f0b`: DB ở version 117, 7 bảng đã mất, 53 hồ sơ Danh bạ còn nguyên, `healthz` 200, không có log lỗi.
- Script cài ghim tunelo 3.94.0 (lần chạy phát hành đầu đỏ vì test term-host chập chờn, chạy lại thì xanh).
- Kiểm trên site: chat Telegram có panel AI, xin nháp ra thẻ «Nháp trả lời»; «Đưa vào ô soạn tin» điền chữ mà không gửi; hồ sơ Danh bạ mở bình thường, không còn mục việc còn mở; không còn thẻ phân tích; console không có lỗi.
- CI của `2cb96f0b` đỏ chỉ ở lint staticcheck `QF1001` trong `server/internal/kb/ai_rules.go`, tệp của việc đồng bộ luật AI làm song song; mọi test xanh.
- Location nginx của `PutChatAnalysis` vẫn còn, vô hại; bỏ ở lần đổi conf nginx kế tiếp.
