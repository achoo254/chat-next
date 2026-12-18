# ADR 0044: Bot «Tình báo» thay màn hình tin; Knowledge bỏ Nguồn dữ liệu và Bộ sưu tập

Trạng thái: **đã chấp nhận** (07/12/2026, quyết định của chủ sở hữu). Phần «Kinh doanh chỉ còn nguồn nhóm chat» bị thay bởi [ADR 0049](./0049-remove-metric-boards.md) (module đã gỡ). Phần bot «Tình báo» và tin (bot hệ thống theo vai vẫn giữ) bị thay bởi [ADR 0051](./0051-remove-news-collection.md) (18/12/2026: đã gỡ hẳn). Thay một phần [ADR 0037](./0037-threat-intel-reader.md),
[ADR 0039](./0039-threat-intel-ai-triage.md), [ADR 0040](./0040-memory-sync-and-data-hub.md), [ADR 0041](./0041-intel-sources-on-server.md),
[ADR 0042](./0042-architecture-menu.md) và [ADR 0043](./0043-kb-ai-knowledge-store.md). Plan: `plans/dattqh/261207-0822-chat-trim-intel-bot/`
của workspace `hoandat-app`. Các phần sau của ADR này áp dụng theo từng phase của plan; mục «Đã làm» ghi phần đã lên prod.

## Bối cảnh

Chat có hai dashboard chỉ để xem (Tình báo, Kiến trúc), một mục Knowledge › Nguồn dữ liệu gom bốn loại nguồn khác nhau, và cây Bộ sưu tập do người
dùng tạo. Chủ sở hữu muốn tinh gọn: bỏ phần chỉ để nhìn, và dùng các khả năng chưa dùng của bot trong chat (bàn phím inline, callback, menu lệnh,
sửa tin) để thay.

## Quyết định

- **Bot hệ thống theo vai.** Một tenant có nhiều bot hệ thống, mỗi vai một bot (`bots.system_role`, migration `0113`): `assistant` (trợ lý, ADR
  cũ) và `intel` (bot «Tình báo», `@tinh_bao_bot`, gói `internal/intelbot`). Bot hệ thống không có token, chạy trong tiến trình api qua các
  hàm in-process của Bot API (`SendAsSystemBot`, `EditAsSystemBot`, `AnswerAsSystemBot`), nên consent, quyền riêng tư, chặn và giới hạn tốc độ
  áp dụng như mọi bot. Mọi chỗ «bot hệ thống» trước đây vẫn có nghĩa là trợ lý.
- **Bot «Tình báo» là nơi duy nhất để xem tin.** Tin an ninh nóng thành tin bot (thay Web Push `intel_hot`; Web Push chỉ còn dùng khi bot không
  khởi động được). Tóm tắt an ninh và top tin kiến trúc gửi mỗi ngày từ giờ chủ chọn (mặc định 8:00 giờ Việt Nam), ghi dấu ngày ở
  `intel_bot_digests` để không gửi trùng. Thứ Hai có link bài tóm tắt tuần. Lệnh: `/hom_nay`, `/tuan`, `/tim`, `/nguon`, `/cai_dat`. Bot chỉ
  phục vụ chủ có dữ liệu tin hoặc nguồn.
- **Chữ của người lạ là chữ thuần.** Bot không parse markdown; link, email, @tên và #thẻ trong chữ tin bị làm vô hiệu; link chỉ đi qua nút url
  (`http`/`https`, chỉ tin kiến trúc vì tin an ninh không giữ link, ADR 0037). Chữ tin không bao giờ vào log.
- **Thông báo đẩy của tin bot «Tình báo» không mang chữ tin**, kể cả khi người dùng bật xem trước; thân luôn là một dòng chung.
- **Nút «Nhờ AI đối chiếu»** (phase 01b): server ghi yêu cầu, máy kéo tin (`kb.intel_reader`, ADR 0041) nhận việc ở lượt hỏi kế tiếp như phân tích
  số liệu, chạy ở mức chỉ đọc theo ADR 0039, gửi kết quả về; bot sửa tin «Đang đối chiếu…» thành kết quả. Server không đẩy việc xuống máy, không giữ
  chữ tin hay kết quả. Trên máy (tunelo 3.87.0+), AI đọc tệp chỉ bằng Read, Grep, Glob, chỉ trong thư mục chủ cho AI dùng (`folders` trừ
  `blockedFolders`); không ghi tệp, không chạy lệnh, không dùng mạng, không công cụ con, của MCP tunelo chỉ được tìm tin chat. Lượt chạy qua Agent SDK với
  đúng hook PreToolUse của phiên chat chỉ-đọc (`panelGuardRefusal`, `sessionGateDecision` ở mức «thư mục» và «chỉ đọc», ADR 0038): chặn tệp giữ bí
  mật theo tên (`.env`, khoá riêng, tệp thông tin xác thực, `.git/config`), thư mục nhạy cảm, thư mục chủ đóng và mọi đường dẫn ngoài thư mục được
  phép; lời gọi còn cần quyền thì bị từ chối vì không có ai để hỏi; kết quả công cụ qua bộ lọc bí mật như phiên chat. Không nạp cài đặt, hook, skill
  hay trí nhớ; thư mục làm việc là thư mục rỗng ngoài mọi thư mục được phép. Tin nằm trong rào "dữ liệu từ người lạ"; kết quả là chữ thuần, tối đa
  3500 ký tự, có `đường_dẫn:dòng` khi liên quan; hạn 8 phút trong lease 10 phút. Giới hạn còn lại như ADR 0039: Grep trong thư mục được phép có thể trả
  dòng của tệp bí mật không theo mẫu tên.
- **Knowledge bỏ «Nguồn dữ liệu», «Bộ sưu tập», «Thư viện» và hai trang tin.** Mọi thứ về trí nhớ và riêng tư của AI (chủ đề trí nhớ, «AI ghi», máy
  đồng bộ trí nhớ, tạm dừng/kiểm tra/hoàn tác/xoá trí nhớ, bài «Ẩn với AI») nằm ở một menu «Trí nhớ AI». Tên bộ sưu tập cũ thành tag; «Ẩn với
  AI» chép xuống từng bài. Bảng `kb.collections` chỉ còn làm cấu trúc nội bộ của «Trí nhớ AI».
- **Kinh doanh chỉ còn nguồn nhóm chat.** Bỏ nguồn tệp, webhook và nhập tay (URL webhook cũ trả `410`); giữ sửa tay con số đã đọc. Nguồn thêm từ
  panel thông tin nhóm.

## Hệ quả

- Đường thu tin (máy tunelo đọc, chấm điểm, đẩy lên) và dữ liệu `kb.intel_*`, `kb.arch_*` không đổi; hợp đồng MCP với máy không đổi ở 01a.
- Quay về bản trước migration `0113` khi bot «Tình báo» đã có là không an toàn: bản cũ tìm trợ lý chỉ bằng `is_system` và có thể nhận nhầm bot
  kia. Migration down từ chối chạy khi còn bot hệ thống khác trợ lý.
- `intel_bot_settings` và `intel_bot_digests` xoá theo tài khoản; cài đặt có trong bản xuất (xem `docs/privacy/data-inventory.md`).

## Đã làm

- 07/12/2026: phase 01a lên prod (bot, tin nóng, tóm tắt, nút, lệnh, thông báo nguồn kiến trúc mới).
- 07/12/2026: gỡ màn hình Tình báo, Kiến trúc, hai trang tin và mục «Nguồn dữ liệu» của Knowledge; gỡ các lời gọi KbService chỉ để xem tin và
  Web Push `intel_hot` (không có bot thì tin nóng được giữ, không báo). Máy đồng bộ trí nhớ nằm trong «Trí nhớ AI»; panel thông tin nhóm có nút
  «Dùng làm nguồn tình báo»; nguồn của bảng Kinh doanh quản lý ở tab «Nguồn» của từng bảng. Các lời gọi quản lý nguồn và máy đọc vẫn giữ.
- 07/12/2026: Kinh doanh chỉ còn nguồn nhóm chat. Migration `0115` xoá các nguồn tệp, webhook và nhập tay cùng mọi thứ bên dưới (đã xuất ra
  ngoài repo trước khi deploy), bỏ bảng `metrics.file_versions`, `webhook_dead_letters`, `notes`, `entry_log` và các cột chỉ chúng dùng, thu hẹp
  loại nguồn về `chat` và loại mẫu về `text`; nguồn chat của bảng bị ảnh hưởng đọc lại tin để dựng lại ngày điền từ số luỹ kế. Tệp mà phiên
  bản tệp giữ được bộ dọn media thu như tệp không còn ai dùng (bỏ ngoại lệ `metrics.file_versions`). URL `POST /hook/m/…` cũ trả `410 Gone`
  mà không đọc thân. Gỡ các lời gọi tạo và quản lý nguồn tệp, webhook, nhập tay, ghi chú và nhật ký nhập khỏi `MetricsService` (số hiệu và tên
  đánh `reserved`), gói đọc bảng tính và thư viện Excel. Nút «Dùng làm nguồn cho bảng…» ở panel thông tin nhóm mở hộp thoại chọn bảng, bộ lọc
  (bot, người gửi, từ khoá) và số ngày đọc lại; tab «Nguồn» chỉ liệt kê nguồn chat với trạng thái, tạm dừng và gỡ. Sửa tay con số đã đọc
  (`point_edits`) giữ nguyên.
- 07/12/2026 (server và web lên prod cùng ngày, commit `06bd1374`, `bfaac7f6`; phần agent tới máy ở bản tunelo kế tiếp): bỏ bộ sưu tập người dùng tạo. Migration KB `0022` (bộ migration
  riêng của `kb`, không phải `server/migrations`): bộ sưu tập là của người dùng khi nó và mọi bộ cấp trên đều không có `purpose`. Với mỗi bài
  trong một bộ như vậy, tên bộ đó và mọi bộ cấp trên thành thẻ theo cách chuẩn hoá thẻ (gộp khoảng trắng, tối đa 64 ký tự, bỏ thẻ trùng không
  phân biệt hoa thường), bộ gần nhất trước; quá 32 thẻ thì bỏ các tên xa nhất (báo bằng NOTICE). Bộ hoặc bộ cấp trên ẩn với AI thì bài được ẩn.
  Cột mới `kb.documents.former_collections` giữ id, tên và thẻ của các bộ đó, để nhật ký riêng tư phát lại sau khi khôi phục vẫn tìm ra bài, và
  công cụ AI còn gửi id bộ cũ vẫn đổi được ra thẻ. Bài ra khỏi bộ, dòng tìm kiếm đánh dấu cũ để dựng lại; `arch_settings.notes_collection_id`
  về rỗng; bộ hệ thống nằm dưới bộ người dùng được đưa lên cấp cao nhất; xoá bộ người dùng tạo; thêm ràng buộc bộ cấp cao nhất phải có
  `purpose`. Migration tự kiểm số bài không đổi, không bài nào trỏ tới bộ đã xoá và số bài ẩn với AI không giảm, sai thì rollback. Down chỉ bỏ
  ràng buộc, không dựng lại dữ liệu. Gỡ RPC `CreateKbCollection`, `MoveKbCollection`, `DeleteKbCollection`, `MoveKbDocument` và trường
  `collection_id` của lệnh tạo bài, lưu từ tin nhắn, tải tệp (số hiệu và tên đánh `reserved`); `ListKbCollections` chỉ trả bộ hệ thống;
  `SetKbCollectionHiddenFromAI` giữ cho bộ hệ thống (công tắc «AI ghi» dừng việc thu). MCP bỏ `kb_list_spaces`, `kb_move_to_collection`;
  tham số `collection`/`space` cũ vẫn nhận và được đọc như thẻ (id bộ cũ đổi ra thẻ của nó). Ghi chú kiến trúc và bài phân tích số liệu chỉ
  mang thẻ. Bộ nhập dữ liệu KB cũ chỉ còn tạo bộ «Trí nhớ», tên Space công khai và bộ sưu tập thành thẻ.
