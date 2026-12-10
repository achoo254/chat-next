# ADR 0034: Mã người trong chữ AI viết, và ai được nêu tên cho AI

Trạng thái: **đã chấp nhận** (30/11/2026). Bổ sung cho [ADR 0032](./0032-reply-assistant-contact-profiles.md) và
[ADR 0033](./0033-contact-profile-versions.md). **Thay một phần bởi [ADR 0046](./0046-reply-drafts-in-ai-panel.md)** (10/12/2026): bản phân tích, việc còn mở và nhắc việc đã gỡ; mã người trong tóm tắt hồ sơ và luật ai được nêu tên cho AI vẫn áp dụng. Mã đã **bật trên prod từ 01/12/2026** (`nameMarksEnabled = true`, commit `656130c0`); cần tunelo 3.51.0 trở lên, bản cũ hơn vẫn chạy bằng chữ thường.

## Bối cảnh

AI viết tên người vào tóm tắt, việc và phần phân tích mà chủ đọc. Khi chủ đổi tên trong Danh bạ, chữ đã lưu vẫn giữ tên cũ. Chữ này cũng được gửi lại
cho AI ở chat khác, kể cả khi nó nhắc tới người mà chủ đã ẩn chat riêng.

## Quyết định

- **Lưu mã, hiện tên.** Chữ được lưu với `{{u:<id>}}`, và đổi thành tên khi đọc. Trong lượt chạy, mã có thêm khoá 16 ký tự hex riêng của lượt. Chuỗi
  giống mã trong tin nhắn, công cụ hay ghi chú vì vậy không thành mã thật. Khoá không phải bí mật; mọi ID vẫn được kiểm. Package `namemarks` không
  dùng database hay luật quyền.
- **Mỗi bản ghi có cờ `name_marks`.** Không có cờ thì chữ được hiện nguyên như đã lưu. Nháp, prompt cho AI của repo và phần chủ dán không dùng mã;
  kết quả có mã trong nháp hoặc prompt bị từ chối. Trong JSON, server chỉ đọc và sửa đúng các field đã liệt kê; số và field lạ giữ nguyên.
- **Một cách gọi tên** (package `peoplenames`, dùng cho app, tin nhắc, AI và file xuất): tên Danh bạ, rồi tên tài khoản. Chủ là «bạn»; người đã xoá là
  «người dùng đã xoá»; người không liên quan là «người chưa rõ», nên không dò được tên từ ID. Mỗi response nạp tên bằng một câu SELECT.
- **Người được chọn từ đúng các tin mà lượt đọc** (sửa 01/12/2026), kể cả khi tin nằm trên nhiều trang hay trong đoạn đọc bù: người gửi, và tối đa 100
  người ngoài chat được tin gọi tên rõ ràng. Tin AI tự tra thêm bằng công cụ thì không thêm ai.
- **Một luật cho việc nêu tên với AI** (`nameableForAI`, dùng cho mọi lượt và tin nhắc): người đó phải còn tồn tại, và đang ở chat được phân tích **hoặc** từng
  có mặt trong một chat Telegram đang hiện của chủ. Ở trường hợp sau, chat riêng giữa chủ và người đó không được bị ẩn, rời hay xoá. Tin nhắn nhắc tới ai không làm đổi luật này.
- **Giữ lại cả đoạn, không che từng tên.** Nếu đoạn nhắc tới người không được phép, AI không nhận đoạn đó, và tóm tắt không bị AI ghi đè. Thẻ báo cho chủ tóm tắt
  nào bị giữ và cách xử lý, nhưng không nêu người gây ra. Tin nhắc chỉ còn câu chung, vì AI đọc được chat trợ lý.
- **`name_refs` ghi ai được nhắc, kể cả khi không có mã.** Cột này nhận ID trong mã cũ và mới, cùng người có tên trong chữ mới. Server chỉ tìm những tên đã
  gửi cho lượt (`people`) hoặc có trong các đoạn đã gửi (`ref_people`). Chủ sửa chữ thì mã mất nhưng ID vẫn giữ; chủ xoá cả tóm tắt và chủ đề thì ID được xoá.
- **Người ngoài chat chỉ được thêm khi tin nhắn gọi tên rõ ràng** (`mentions.go`), hai người còn ở cùng một chat đang hiện, và chủ còn xem được một
  tin của người đó trong 2.000 tin gần nhất. Không chắc thì không thêm ai. Chat có trên 2.000 thành viên thì không thêm, vì phải so với mọi tên trong chat.
  Tên được so bằng Go, vì `lower()` của PostgreSQL phụ thuộc collation.
- **Việc trùng có một luật về hạn:** chữ trùng chỉ là việc mới khi hạn muộn hơn ít nhất 24 giờ. Server nhận ra việc bị chép lại bằng SHA-256
  của chữ đã gửi, kể cả khi người trong đó vừa đổi tên. Khi một bên có mã và bên kia không, nếu có hai người trùng tên thì giữ việc mới.
- **Việc từ trước lần xoá lịch sử không được gửi cho AI.** Mỗi việc lưu `visible_from_seq` lúc được tìm thấy; việc cũ không có mốc được tính là 0.
- **Nhắc việc có ba bước: giữ chỗ, gửi, hoàn tất;** không giữ transaction trong lúc gửi. Mỗi tin có một `remind_batch`, là cơ sở của `random_id`, nên lần gửi lại nhận
  đúng tin cũ. Nhóm quá 2 phút được khoá **toàn bộ** (không `SKIP LOCKED`) rồi gửi lại, không thêm việc. Giữ chỗ chỉ có hiệu lực khi `remind_due_at` vẫn
  bằng hạn của việc, nên việc đã dời hạn được nhắc lại bằng một tin riêng.
- **Xoá chat riêng không bị ẩn sẽ xoá cả cặp trong `private_chats`.** Nếu chat đang ẩn thì giữ cặp để tiếp tục giấu người đó.
- **Đổi tên hoặc xoá người ở bridge** được báo cho chủ tài khoản ở nền, sau khi đã lưu; các thay đổi gần nhau gộp thành một sự kiện. Không báo ngay tại chỗ,
  vì việc đổi tên có thể xảy ra khi một transaction của chat đang mở.

## Hệ quả

- **Không quay về bản server cũ hơn `8c73b6f1`:** dữ liệu đã có mã, và bản cũ sẽ hiện mã thô. Tắt hằng số chỉ ngừng cấp mã cho lượt mới. Cách quay về
  an toàn nằm trong [hướng dẫn deploy](../deployment-guide.md#rollback).
- Chữ cũ không được sửa hàng loạt: việc và tóm tắt ghi từ trước vẫn giữ tên và từ cũ tới khi AI viết lại hoặc chủ sửa.
- AI chọn mã theo hướng dẫn trong prompt, nên server không bảo đảm AI luôn chọn đúng người trong danh sách. Khi đổi prompt hay model, hãy chạy lại bộ thử
  bằng dữ liệu giả (chat riêng, nhóm, trùng tên và người ngoài chat). Nếu gọi nhầm người hoặc lọt mã thì không phát hành.
- `name_refs` có thể bỏ sót: tên AI lấy từ tin nhắn hay công cụ, tên viết khác, tên đổi trong lúc chạy, và tên chủ tự gõ. Nó cũng có thể ghi nhầm (một
  từ trùng tên); khi đó chủ có thể làm theo cách gỡ trên thẻ.
- Ghi chú, lời dặn, phần dán, mẫu giọng văn, tiêu đề chat, tin nhắn và kết quả công cụ không thuộc luật này. AI đã đọc gì thì không rút lại được.
- Đoạn chỉ bị ẩn **sau** Begin vẫn có thể được Put cập nhật, vì AI đã đọc đủ chữ. ID được giữ, nên lượt sau sẽ giấu đoạn đó.

## Cách thay đổi an toàn

- Thêm nơi đọc chữ AI viết: đọc cờ cùng chữ, rồi dùng `showNames` hoặc `peoplenames.Load`. Thêm nơi gửi chữ cho AI: dùng thêm `accessForAI`.
- Thêm field JSON có mã: khai báo trong `namemarks/result.go`, cùng với cách tunelo kiểm độ dài (mỗi mã tính 64 ký tự).
- Không thay đổi `name_refs` để «dọn» ID đã cũ: tên cũ có thể vẫn còn trong chữ.
