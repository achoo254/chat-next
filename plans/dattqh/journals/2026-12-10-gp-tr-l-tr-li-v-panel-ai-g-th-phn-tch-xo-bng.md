---
title: "Gộp trợ lý trả lời về panel AI: gỡ thẻ phân tích, xoá bảng"
date: 2026-12-10
summary: Nháp trả lời chỉ còn ở panel AI; tunelo 3.94.0 gỡ phân tích; migration 0117 xoá 7 bảng sau sao lưu; deploy và kiểm trên site
---

# Gộp trợ lý trả lời về panel AI: gỡ thẻ phân tích, xoá bảng

## What happened

- Nguyên nhân gốc: panel AI (Sonnet) báo "đã có nháp" dù không có tool call hay khối nháp nào, vì hai hệ soạn nháp chạy song song (thẻ «Trợ lý trả lời» tự phân tích và panel AI). Plan `plans/dattqh/261210-0609-gop-tro-ly-ve-panel` gộp về một chỗ.
- Phase 1–3 (đã deploy trước): tool `chat_draft_reply` vẽ thẻ «Nháp trả lời», panel đọc hồ sơ qua `chat_get_contact_profiles`, bỏ chip phụ, gỡ thẻ trên web, sửa lỗi AI chép lại nháp (`7adb9cf4`).
- Phase 4 (`97f4ec95`, `5c82a3d5`): gỡ phân tích khỏi tunelo, server, proto (reserved field, `buf.yaml` cho phép xoá); tunelo 3.94.0. Phiên song song có dòng `jevKey` chưa commit lọt vào commit của tôi làm bản phát hành đỏ; sửa bằng cách dựng blob qua `git update-index --cacheinfo` rồi force-push tag. Lần phát hành sau đỏ vì test term-host chập chờn (`path_switch_relay_direct_relay_direct_is_byte_exact`), chạy lại thì xanh; ghim script cài `2cb96f0b`.
- Phase 5 (`e0652510`): migration `0117_drop_reply_analysis.sql` xoá 7 bảng (phân tích, lượt chạy, dữ liệu tạm, việc còn mở, vai đoán, kết quả nháp, cảnh báo trần), cột trần/cách chạy/model, trigger và hàm kèm; giữ `contact_profiles`, lời dặn chat, luật `ai_withheld`. Down tạo lại bảng rỗng. Bản xuất dữ liệu, khoá xoá tài khoản, test migration cũ (lùi về 116 trước khi kiểm), ADR 0032–0034, bảng kê dữ liệu và trang pháp lý 3 ngôn ngữ cập nhật theo.
- Sao lưu prod trước deploy: `chat-20261210-084258.dump` và dump riêng `reply-analysis-retired-20261210-084309.dump` (9 bảng dữ liệu). Mất: 101 phân tích, 70 lượt chạy, 43 việc còn mở, 12 vai đoán, 5 kết quả nháp.
- Deploy xanh; DB version 117, 53 hồ sơ còn nguyên, healthz 200. Kiểm Chrome: thẻ nháp hiện, «Đưa vào ô soạn tin» điền không gửi, hồ sơ mở được, không còn thẻ phân tích.
- CI đỏ tạm vì lint `QF1001` ở `kb/ai_rules.go` của phiên song song; họ sửa ở `e0a9b723`, CI `6a38d600` xanh.
- Xoá worktree `chat-next-wt-reply-assistant` sau khi `git cherry` xác nhận cả 33 commit đã có trên `main`.

## Decision

- Panel AI là nơi duy nhất soạn nháp; nháp chỉ vào ô soạn tin khi có khối nháp và người dùng bấm.
- Giữ hồ sơ Danh bạ và lời dặn chat; bỏ việc còn mở, nhắc việc, mẫu giọng, vai đoán, trần ngày.
- Xoá bảng thật sự (không để rỗng), sau dump riêng; không cần `pg_dump` local vì lấy DDL từ dump trên server.

## Lessons

- Cây làm việc dùng chung với phiên khác: commit bằng pathspec vẫn có thể kéo dòng chưa commit của họ trong cùng tệp; kiểm `git diff --cached` từng tệp trước khi commit.
- `golangci-lint` local panic vì lệch phiên bản Go; lỗi unused chỉ lộ trên CI, nên khi cắt test cần rà helper thừa bằng tay.

## Next steps

- Bỏ location nginx `PutChatAnalysis` ở lần đổi conf nginx kế tiếp (cần quyền root, ngoài đường deploy chuẩn).
- Theo dõi test term-host chập chờn nếu tái diễn.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
