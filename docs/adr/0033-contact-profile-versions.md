# ADR 0033: Phiên bản hồ sơ Danh bạ và dữ liệu tạm của lượt phân tích

Trạng thái: **đã chấp nhận** (30/11/2026). Bổ sung cho [ADR 0032](./0032-reply-assistant-contact-profiles.md). **Thay một phần bởi [ADR 0046](./0046-reply-drafts-in-ai-panel.md)** (10/12/2026): không còn lượt phân tích nên dữ liệu tạm của lượt (`reply_run_contexts`) đã xoá; `revision` và `incarnation` của hồ sơ vẫn giữ cho form.

## Bối cảnh

Một lượt phân tích đọc hồ sơ khi bắt đầu và ghi kết quả vài phút sau. Trong lúc đó, chủ có thể sửa, xoá hay thêm lại hồ sơ, và một chat khác cũng có thể
ghi vào hồ sơ đó. Form hồ sơ cũng ghi lại cả hồ sơ từ bản nó đã mở. Cả hai đều có thể đè lên thay đổi mà chúng chưa thấy. `updated_at` không dùng để so
được: `now()` là giờ bắt đầu transaction, nên một lần ghi sau vẫn có thể mang giờ cũ hơn.

## Quyết định

- **Mỗi hồ sơ có hai số do trigger cấp từ sequence.** `revision` đổi sau mỗi lần ghi, kể cả khi binary cũ ghi. `incarnation` chỉ được cấp khi thêm hồ
  sơ, nên hồ sơ xoá rồi thêm lại là một hồ sơ khác. Hồ sơ cũ có số 1, sequence bắt đầu từ 2. Default là hằng số: default dùng `nextval` sẽ ghi lại
  cả bảng, và transaction có snapshot cũ sẽ thấy bảng trống.
- **Kết quả chỉ được ghi vào những gì lượt đã đọc.** Begin lưu hai số của từng hồ sơ trong `reply_run_contexts`. Tóm tắt và chủ đề chỉ được ghi khi cả hai số
  còn khớp và lượt đã được đọc chúng. Việc còn mở chỉ cần đúng `incarnation`, nên sửa ghi chú không làm mất việc. Phần không được ghi có thể phải
  chờ lượt sau; bản phân tích vẫn được lưu.
- **Form gửi `expected_revision`.** `0` nghĩa là chưa có hồ sơ. Khác với bản đang lưu thì server trả `profile_changed` và không ghi gì. Web giữ chữ đã nhập, tự
  ghép các mục chỉ một bên đổi, để chủ chọn khi cả hai bên cùng đổi, và không tự tạo lại hồ sơ đã bị xoá. Client cũ không gửi trường này thì vẫn ghi đè như
  trước. Web không bao giờ coi «server cũ không trả revision» là `0`.
- **Dữ liệu tạm nằm ở bảng riêng và tự hết hạn sau 15 phút.** Bảng chỉ có ID và số. Dữ liệu bị xoá khi lượt kết thúc, khi chat bị ẩn, rời, xoá lịch sử hay
  xoá, và khi hết hạn (vòng nền mỗi phút, và mỗi khi có lượt mới). Trigger làm việc này cả khi binary cũ đang chạy. `has_context` phân biệt lượt đã mất dữ
  liệu tạm (kết quả bị từ chối) với lượt do binary cũ bắt đầu (chỉ lưu bản phân tích). Xoá một người không sửa dữ liệu tạm của chủ khác.
- **Kết quả chắc chắn bị từ chối vẫn kết thúc lượt**, trong một transaction riêng. Lỗi tạm thời thì không. Xoá lịch sử giữa lượt không phải lỗi: kết quả bị
  bỏ và lượt kết thúc.
- **Một thứ tự khoá** (package `replylock`): khoá chủ, chat, thành viên, lượt, dữ liệu tạm, phân tích, hồ sơ theo người, rồi việc theo ID.
  - Gỡ tài khoản bridge và xoá tài khoản lấy khoá chủ ở câu lệnh đầu tiên, rồi khoá hồ sơ và việc, trước khi sửa `users`. Không lấy khoá chủ trong trigger.
  - Xoá một hồ sơ không lấy khoá chủ: thao tác này có thể chờ việc đang được nhắc, và mọi thao tác khác của chủ sẽ phải chờ theo.
  - Câu dọn dữ liệu tạm bỏ qua dòng đang bị khoá (`SKIP LOCKED`). Binary cũ khoá lượt trước chat, nên chờ những dòng này sẽ gây deadlock.
  - Transaction bị deadlock được chạy lại tối đa ba lần. Đây chỉ là lưới an toàn.
  - Các transaction này dùng READ COMMITTED: với `REPEATABLE READ`, snapshot được tạo trước khi chờ khoá xong.
- **Web tách người đang chờ khỏi người của bản phân tích.** Server trả `newest_pending_from_id`, vì web có thể chưa tải tin mới nhất. Không bao giờ đặt nội dung
  phân tích của một người dưới tên người khác, kể cả khi điền sẵn form.
- **Gợi ý thay đổi có thể bị mất.** Web tải lại Danh bạ khi bắt đầu dùng, khi cửa sổ hiện lại và sau `accountReset` (đồng bộ lại từ đầu). Kết quả được
  yêu cầu trước một thay đổi trên thiết bị này không được hiện đè lên thay đổi đó. Tin mới trong chat đang mở chỉ cập nhật người đang chờ, không chạy AI.

## Hệ quả

- Khi quay về binary trước, trigger vẫn cấp số và dọn dữ liệu tạm của lượt kết thúc, nhưng binary đó không kiểm số và không theo thứ tự khoá mới. Dữ
  liệu tạm của lượt bỏ dở có thể quá hạn tới khi có lượt mới. Không cần sửa dữ liệu tay.
- Cho tới khi nhắc việc không còn giữ transaction trong lúc gửi, gỡ tài khoản bridge hoặc xoá tài khoản có thể giữ khoá chủ tới 30 giây.

## Cách thay đổi an toàn

Thêm dữ liệu cho một lượt: thêm cột cho phép NULL hoặc có default vào `reply_run_contexts`. Mọi đường dọn xoá cả dòng, nên không cần sửa trigger. Thêm một
thao tác khoá các bảng này: theo thứ tự của `replylock`, và thêm test cho hai kết nối chờ nhau, không dùng `sleep` làm điểm chờ.
