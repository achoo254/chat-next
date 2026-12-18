# ADR 0052: Chỉ giữ tệp chép từ app khác 7 ngày

Trạng thái: **đã chấp nhận** (18/12/2026, quyết định của chủ sở hữu). Bổ sung phần tệp của [ADR 0022](./0022-chat-bridge.md).

## Bối cảnh

Chat Bridge chép mọi ảnh, video, tin thoại, nhãn dán và tệp của chat Telegram, Zalo đã đồng bộ vào kho media của chủ tài khoản, và giữ mãi.
Trên máy chủ ngày 18/12/2026 có khoảng 11 nghìn tệp Telegram (3 GB, trong đó 1,9 GB đã quá 7 ngày) và khoảng 180 tệp Zalo. Tệp cũ hiếm khi
được mở lại, nhưng làm đầy hạn mức của chủ (khi đó tệp mới thành dòng chữ) và đĩa của máy chủ. Telegram vẫn giữ tệp gốc, nên Chat có thể tải
lại khi cần; Zalo thì không: Chat không giữ link tệp của Zalo, và link CDN của Zalo cũng hết hạn.

## Quyết định

- **Hạn giữ:** tệp chép từ Telegram và Zalo được giữ 7 ngày, tính từ lúc tệp được lưu (`files.created_at`). Tin mới chép lại đúng tệp đó (kho
  trả lại dòng cũ vì trùng nội dung) làm hạn tính lại từ đầu, kể cả khi tải lại theo yêu cầu.
- **Khi quá hạn:** engine của Bridge, mỗi 10 phút (tối đa 10 lượt 100 tệp, không chạy khi đang sao lưu, như việc dọn tệp), bỏ tệp khỏi tin
  qua `ImportTx.DropFile`: tin thành đúng dòng chữ mà Bridge dùng khi kho đầy (`[Ảnh]\nchú thích`, `[Tệp: a.pdf]`, `[Nhãn dán]`…), giữ chú thích,
  định dạng, nút và xem trước link, không đánh dấu đã chỉnh sửa; tham chiếu trong `message_files` mất, và việc dọn tệp không còn ai dùng
  (`media.CollectFiles`) xoá tệp. Chạy lại không đổi gì thêm.
- **Tệp nào bị bỏ:** chỉ tệp mà mọi chỗ dùng đều là tin chép từ app khác (có khoá trong `external_messages`, không phải tin Chat gửi đi qua
  `external_outbox`), trong chat còn sống mà chủ tài khoản còn là thành viên. Tệp gửi thẳng trong Chat, ảnh đại diện, ảnh nhóm, nhãn dán trong bộ
  và ảnh xem trước link không bao giờ hết hạn, kể cả khi trùng nội dung với một tệp chép về.
- **Ghi lý do của dòng chữ:** mỗi tin bỏ tệp vì quá hạn có một dòng `external_expired_files` (migration `0121`: chat, tin, tài khoản, loại và tên
  tệp). Việc nạp lại nhãn tự động (lúc khởi động và 30 phút sau khi kho đầy) bỏ qua các tin này, nên tệp cũ không bị tải lại hàng loạt; chỉ nhãn
  do kho đầy mới tự nạp lại.
- **Telegram tải lại theo yêu cầu:** tin có `Message.file_restorable`; web hiện dòng «Chat chỉ giữ tệp từ Telegram 7 ngày» với nút **Tải lại**.
  `BridgeService.RestoreBridgeFile` (chỉ chủ tài khoản bridge, tài khoản đang hoạt động) đặt `restore_requested_at`; lượt đồng bộ của tài khoản
  lấy tối đa 5 yêu cầu mỗi lượt và tải lại theo đường của việc nạp nhãn (`FetchMedia` → `storeStream` → `ImportTx.Attach`, chừa 10% cuối của kho),
  rồi xoá dòng ghi. Không tải được (Telegram không còn tệp, kho không còn chỗ) thì yêu cầu được trả lời, tin giữ dòng chữ và chủ bấm lại được.
- **Zalo không tải lại:** tin Zalo quá hạn chỉ giữ dòng chữ, không có cờ và không có nút; `RestoreBridgeFile` trả `feature_unsupported`.

## Hệ quả

- Kho của chủ và đĩa máy chủ chỉ còn tệp chép về trong 7 ngày gần nhất; lần chạy đầu sau deploy bỏ khoảng 1,9 GB tệp Telegram trong vài lượt.
- Mỗi tin bị bỏ tệp gửi một cập nhật sửa tin tới các thiết bị của chủ (lần đầu là vài nghìn), nên app thấy dòng chữ và nút mà không cần tải lại.
- Tìm kiếm theo loại «ảnh», «tệp» không còn ra tin đã bỏ tệp; tin đó tìm được theo chữ của nhãn và chú thích.
- Chuyển tiếp tin đã bỏ tệp chỉ chuyển dòng chữ, không chuyển cờ tải lại.
- Binary trước bản này bỏ qua bảng mới; quay về bản trước thì việc nạp nhãn tự động sẽ tải lại các tệp Telegram đã bỏ (kho chừa 10% vẫn chặn).

## Thay đổi an toàn

Đổi số ngày thì sửa `fileRetention` trong `server/internal/bridge/engine/file_expiry.go` cùng tài liệu và chữ trên web. Muốn giữ tệp lâu hơn cho
từng chat thì viết ADR mới. Cho Zalo tải lại thì phải giữ được link tệp lâu dài, điều Zalo không cho.
