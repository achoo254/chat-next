# ADR 0045: Knowledge do AI tự quản, mức mật do Cố vấn chọn

Trạng thái: **đã chấp nhận** (07/12/2026, quyết định của chủ sở hữu: «tôi không viết bài trong kb, AI tự quản lý»). Thay phần duyệt của
[ADR 0035](./0035-knowledge-base-in-chat.md) và [ADR 0043](./0043-kb-ai-knowledge-store.md). Plan: `plans/dattqh/261207-2129-kb-ai-managed/`
của workspace `hoandat-app`.

## Bối cảnh

ADR 0043 cho máy tunelo tự ghi bài mới vào «AI ghi», nhưng bộ thu không tra kho trước khi ghi, nên bài trùng nhau, và mỗi bài mang nhãn «chưa
xem» chờ chủ đọc lại. Chủ không viết bài và không muốn duyệt hay kiểm trùng từng bài: kho tri thức đọc ghi tự động thì AI phải tự giữ cho sạch.
Chủ cũng bỏ luật «hồ sơ sự cố an ninh không vào Knowledge», thay bằng mức mật trên mỗi bài.

## Quyết định

- **AI quản toàn bộ kho.** Chủ chỉ đọc, tìm và hỏi. AI được sửa cả bài mà phiên bản mới nhất do người viết. Vẫn giữ: AI không xoá vĩnh viễn,
  không tự công khai hay tạo link, không sửa bài đang chia sẻ (`kb_shared`), chặn bí mật (`kb_secret_detected`).
- **Ghi thẳng, không duyệt.** `kb_save_note` và `kb_update_note` của phiên chat ghi trong một lần gọi (bỏ `confirm_token`), bài vẫn riêng tư.
  Web bỏ nhãn «chưa xem» và nút «Đánh dấu đã xem»; cột `reviewed_at` và RPC `MarkKbDocumentReviewed` để nguyên, không dùng.
- **Tra trước khi ghi.** Bộ thu tìm các bài gần nhất của chủ, đọc đủ vài bài đầu, rồi Claude chọn bỏ qua, bổ sung vào bài có sẵn (phiên bản
  mới) hoặc tạo bài mới, và gán 1–3 chủ đề dạng đường dẫn (`Hạ tầng/Ceph`), ưu tiên nhánh đã có. Mô tả công cụ của phiên chat yêu cầu như vậy.
- **Ba mức mật** (migration KB `0023`, chỉ thêm): `kb.documents.classification` là `public` (Công khai), `normal` (Thường, mặc định) hoặc
  `confidential` (Bảo mật). Bảo mật = chỉ chủ đọc: không bật công khai, không tạo link (`kb_confidential`); nâng lên Bảo mật thu hồi công khai
  và mọi link trong cùng transaction, ghi nhật ký riêng tư như mọi thao tác giảm quyền. Không có chia sẻ theo người.
- **Cố vấn chọn mức.** Máy nhờ Claude soạn mô tả trừu tượng về loại thông tin bài chứa (không chép nội dung, tên, IP hay IOC), qua bộ lọc
  `outboundBody`, rồi hỏi Jev. Cố vấn chắc thì theo; không chắc thì lấy mức chặt hơn trong hai mức cao nhất; hạ mức chỉ khi chắc; lỗi, từ chối
  hay không có khoá thì tạm Bảo mật (`verdict: fallback`) và cân lại sau. Kết quả lưu ở `classification_meta`, `classification_by = advisor`.
  Chủ đổi mức trên web (`SetKbDocumentClassification`, `classification_by = owner`); máy không đổi lại mức chủ đã đặt (`owner_set`).
- **Công cụ của máy** (chỉ client `tunelo-agent`, không nằm trong nhóm công cụ nào của phiên AI): `kb_capture_update`, `kb_capture_trash`,
  `kb_capture_classify`, `kb_capture_list`, `kb_capture_topic_art`, cùng `kb_capture_note` nhận thêm thẻ và mức. Mọi lần ghi có `op_id`.
  Trần: tạo mới 50 bài mỗi 24 giờ; sửa, bỏ, đổi mức chung 200 lần mỗi 24 giờ cho mỗi chủ (`kb_capture_cap`).
- **Dọn hằng tuần** trên máy tunelo: gộp bài trùng (giữ bài cũ, bài kia vào thùng rác kèm `trash_kept_id`), đổi tên nhánh trùng nghĩa, bỏ bài AI
  rỗng, tối đa 20 thay đổi mỗi lượt; cân mức cho tối đa 30 bài mà chưa ai chọn mức (kể cả mức Thường mặc định từ migration) hoặc đang
  `fallback`. Bài người viết không bị bỏ vào thùng rác. Bài đang chia sẻ (công khai hay có link) không được dọn hay cân lại: việc chia sẻ là chủ chọn.
  Xem trước bằng `tunelo kb-curate --dry-run`; tắt bằng `kbCurate: false` trong cấu hình máy.
- **Phiên điều tra sự cố** không còn bị bộ thu bỏ qua; mức Bảo mật bảo vệ bài sinh ra.
- **Mục lục.** Thẻ có `/` dựng thành cây ở menu «Mục lục». Mỗi nhánh gốc có một pha lê (bảng `kb.topic_art`, máy chọn trong 16 pha lê của kb
  cũ cùng `git` và `api` vẽ thêm 08/12/2026; máy chưa chọn hoặc chọn `personal` thì Chat đoán theo tên nhánh, không đoán được thì lấy một
  pha lê cố định theo tên, để lưới không còn một màu); mỗi bài có một hành tinh, màu theo nhánh gốc, kiểu cố định theo id bài.
- **Bài Kiến trúc** (bài tuần, bài mẫu) mang chủ đề `Kiến trúc/…` và mức do Cố vấn chọn, như mọi bài máy ghi.

## Hệ quả

- Máy chủ vẫn không chạy AI và không giữ khoá Cố vấn (ADR 0028, 0035): mọi việc xếp, gộp, phân loại chạy trên máy tunelo của chủ.
- Gộp sai được hoàn tác bằng lịch sử phiên bản và thùng rác 30 ngày.
- Khôi phục DB rồi phát lại nhật ký riêng tư thì việc thu hồi công khai và link được áp lại, nhưng nhãn Bảo mật có thể về Thường cho tới lần cân
  sau; công khai lại vẫn chỉ chủ làm được.
- Bản tunelo mới chạy được với server cũ (bỏ các trường mới khi server chưa biết); server mới nhận tunelo cũ.

## Thay đổi an toàn

Cho AI tự công khai hay tạo link, xoá vĩnh viễn, bỏ trần, hoặc cho phiên AI dùng các công cụ `kb_capture_*` cần ADR mới.
