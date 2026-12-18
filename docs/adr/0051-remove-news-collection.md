# ADR 0051: Gỡ thu thập tin và bot Tình báo

Trạng thái: **đã chấp nhận** (18/12/2026, quyết định của chủ sở hữu). Thay [ADR 0037](./0037-threat-intel-reader.md),
[ADR 0039](./0039-threat-intel-ai-triage.md), [ADR 0041](./0041-intel-sources-on-server.md), [ADR 0042](./0042-architecture-menu.md) và phần
tin cùng bot «Tình báo» của [ADR 0044](./0044-intel-bot-and-lean-knowledge.md) (bot hệ thống theo vai và phần Knowledge tinh gọn vẫn giữ).

## Bối cảnh

Máy tunelo của chủ tự đọc tin an ninh trong các nhóm chat đã chọn và tin kiến trúc, giải pháp trong kênh Telegram và mạng mở, chấm điểm, gửi về
Knowledge; bot «Tình báo» đưa tin nóng, tóm tắt hằng ngày và nút «Nhờ AI đối chiếu» vào một chat; mỗi tuần máy viết một bài tóm tắt và vài ghi
chú mẫu kiến trúc vào Knowledge. Ngày 18/12/2026 chủ sở hữu chọn gỡ hẳn mọi việc thu thập tin tự động, cả code lẫn dữ liệu, không giữ bản nào.

## Quyết định

- **Trước khi gỡ code:** migration KB `0026` bỏ mọi nguồn Kiến trúc và bỏ chọn máy đọc của cả hai loại tin, nên vòng dọn dẹp KB rời từng kênh
  Telegram mà tính năng đã vào (kênh chủ có sẵn từ trước thì giữ) và không máy nào đọc thêm. Kênh đã rời xong rồi mới gỡ code.
- **Web:** bỏ nút «Dùng làm nguồn tình báo» trong thông tin nhóm và các lời gọi nguồn tin, Kiến trúc của Knowledge. Nhãn nguồn gốc
  `intel_digest` của bài Knowledge giữ lại cho bài AI thu từ trước, nếu còn.
- **Server:** bỏ package `internal/intelbot` (bot «Tình báo»: tin nóng, tóm tắt, lệnh, nút, «Nhờ AI đối chiếu»), `internal/archjoin` (vào và
  rời kênh qua Chat Bridge) cùng phần kênh công khai của Bridge (tìm, gợi ý, đọc mẫu, vào kênh lưu trữ), phần tin an ninh, nguồn tình báo và
  Kiến trúc của `internal/kb`, tool MCP `kb_intel_*` và `kb_arch_*`, hai lời gọi máy `ClaimIntelTriage` và `PostIntelTriage`, push của bot,
  niêm phong lại chữ tin khi xoay khoá, `intel.json`, `arch.json` và cài đặt bot trong bản xuất dữ liệu. Bài thu của AI không còn nhận nguồn gốc
  `intel_digest` hay `arch_digest`.
- **Agent tunelo:** bỏ bộ đọc tin an ninh, bộ đọc, dò nguồn, thử nguồn, dịch và viết ghi chú của Kiến trúc, việc đối chiếu của bot và lệnh
  `tunelo arch-credentials`. Bản tunelo mới không làm việc nào trong số đó. Máy còn chạy bản cũ vẫn gọi các tool đã bỏ: máy chủ trả lỗi
  `unknown tool` của MCP (lời gọi máy đã bỏ trả lỗi của Connect), không chạy gì và không ghi log lỗi; máy cũ chỉ ghi log của nó cho tới khi lên
  bản mới. Tệp cũ trên máy (danh sách nguồn, tin đã đọc, mật khẩu ứng dụng đã niêm của Kiến trúc) không bị bản mới đọc hay xoá: muốn dọn thì
  xoá tay `chat-intel*.json`, `chat-intel-flagged/`, `arch-*.json` và `intel-triage/` trong thư mục dữ liệu của tunelo, `arch-credentials.json`
  trong thư mục cấu hình.
- **Proto:** bỏ các RPC, message và enum nguồn tình báo, Kiến trúc trong `kb.proto`, hai RPC đối chiếu trong `machines.proto`; các frame
  `chat_intel_*` đã nghỉ của `remote.proto` giữ số 218 tới 221 và tên ở `reserved`. `buf.yaml` ghi các ngoại lệ breaking này.
- **Dữ liệu (xoá sạch, không dump):**
  - Migration KB `0027` xoá vĩnh viễn các bài Knowledge mà tóm tắt tuần và ghi chú mẫu đã thành (bài có trong `kb.arch_notes`, có nguồn gốc
    `arch_digest`, hoặc mang thẻ `kien-truc-tuan`, `mau-kien-truc`) như khi xoá vĩnh viễn từ thùng rác: liên kết, phiên bản, thẻ, ghim, vị trí
    đọc, nguồn chat, mã hoàn tác, link chia sẻ, ảnh bài, dòng tìm kiếm, và tệp (đối tượng vào hàng đợi `kb_object_trash`, vòng dọn dẹp xoá khỏi
    kho). Rồi xoá mọi bảng `kb.intel_*` và `kb.arch_*`.
  - Migration `0120` xoá `intel_bot_settings`, `intel_bot_digests`, `intel_bot_triage_jobs`.
  - Bot «Tình báo» bị máy chủ xoá ở lần khởi động đầu sau deploy (bot hệ thống có vai máy chủ không còn chạy): chat riêng của bot với từng người
    bị xoá cho cả hai bên (thiết bị nhận `chat_deleted`, tin bị dọn sau như chat của tài khoản đã xoá), rồi bot bị xoá như bot người dùng xoá:
    không token, không cập nhật chờ, tên người dùng được trả lại, hồ sơ ẩn; dòng người dùng của bot còn lại làm tác giả. SQL không làm việc này vì
    không gửi được `chat_deleted` tới thiết bị.

## Hệ quả

- Binary trước `0027`/`0120` không chạy được phần tin trên schema mới; quay code về bản trước thì phải chạy migration xuống trước.
- Migration xuống chạy lại phần Up của KB `0014` tới `0020`, và tạo lại ba bảng của bot, cho bảng rỗng; tin, nguồn và các bài đã xoá không lấy
  lại được. Bản sao lưu DB làm trước deploy vẫn còn tin: muốn xoá sạch hẳn như [ADR 0049](./0049-remove-metric-boards.md) thì xoá các bản đó rồi
  tạo bản sao lưu mới.
- Một tập set-aside (`kb_void_*`) có từ trước vẫn có thể giữ bảng tin cũ: xoá tài khoản vẫn dọn dữ liệu của tài khoản đó trong các bảng này cho
  tới khi tập set-aside hết hạn.

## Thay đổi an toàn

Muốn có lại việc đọc tin thì viết ADR mới: thiết kế lại từ nhu cầu thật, không khôi phục nguyên trạng.
