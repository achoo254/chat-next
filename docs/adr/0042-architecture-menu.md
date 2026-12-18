# ADR 0042: Menu Kiến trúc, bảng riêng trong Knowledge, Cố vấn tự duyệt nguồn

Trạng thái: **bị thay thế bởi [ADR 0051](./0051-remove-news-collection.md)** (18/12/2026: thu thập tin đã gỡ hẳn). Đã chấp nhận (05/12/2026, quyết định của chủ sở hữu). Dựa trên [ADR 0040](./0040-memory-sync-and-data-hub.md) (Knowledge là
kho dữ liệu chung) và [ADR 0041](./0041-intel-sources-on-server.md) (nguồn lưu trên máy chủ, một máy đọc); không đổi đường Tình báo. Thay một phần bởi [ADR 0044](./0044-intel-bot-and-lean-knowledge.md) (07/12/2026): xem tin qua bot «Tình báo», Knowledge bỏ Nguồn dữ liệu và Bộ sưu tập.

## Bối cảnh

Chủ muốn đọc tin đã lọc về kiến trúc và giải pháp (cloud, API, connection pool, rate limit, design system, các mẫu mới) từ kênh Telegram công khai
và mạng mở, có liên kết bài gốc. Tin loại này khác tin an ninh: không có bậc nóng, giữ lâu hơn, cùng một bài hay được nhiều kênh đăng lại, và
nguồn thay đổi liên tục nên cần một job tự tìm nguồn mới. Chủ không muốn tự duyệt từng nguồn.

## Quyết định

- **Menu riêng, bảng riêng.** «Kiến trúc» là menu riêng, không trộn với «Tình báo». Dữ liệu nằm trong Knowledge (migration KB `0017`):
  `kb.arch_settings` (máy đọc và từ khoá hạt giống, tối đa 30), `kb.arch_sources` (nguồn và ứng viên kèm quyết định), `kb.arch_items` (tin),
  `kb.arch_joins` (đếm lần vào kênh mỗi ngày). Bật cùng `KB_ENABLED`, đọc và ghi theo chủ; nguồn hay tin của người khác là `kb_not_found`.
- **Máy đọc riêng.** Chủ chọn máy đọc Kiến trúc tách khỏi máy kéo Tình báo; giao diện gợi ý máy đang đọc Tình báo làm mặc định
  (`GetArchSources` trả cả hai). Chỉ máy đó đọc và ghi qua công cụ MCP nội bộ nhóm `kb` (`kb_arch_reading` `kb:read`; `kb_arch_report`,
  `kb_arch_candidates_add`, `kb_arch_decide`, `kb_arch_items_add` `kb:write`, đều có `op_id`: máy gửi một `op_id` cho mỗi lần ghi, báo cáo
  chưa được trả lời thì gửi lại nguyên văn với đúng `op_id` đó trước lượt đọc sau, nên mất câu trả lời không làm đếm hai lần); máy khác nhận
  `reader: false` hoặc `kb_arch_not_reader`. `kb_arch_reading` trả thêm `known`: mọi nguồn của chủ ở mọi trạng thái, chỉ `{kind, ref}`. Máy chủ không gọi Jev cho tính năng này (ADR 0028); mạng ngoài duy nhất nó gọi là Telegram, trên tài khoản Bridge của
  chủ (mục dưới).
- **Cố vấn tự duyệt nguồn.** Job trên máy tìm ứng viên (tối đa 10 mới mỗi ngày, bỏ qua nguồn đã có ở mọi trạng thái theo `known` trước khi lấy
  mẫu; mỗi lượt tối đa 25 lần gọi Telegram gồm tìm, kênh tương tự và lấy mẫu, giữ phần cho lấy mẫu), chấm điểm trên tin mẫu rồi hỏi Cố vấn: duyệt (vào thử), từ chối, để sau (hỏi lại sau 7 ngày); hết thời gian thử thì giữ hoặc bỏ. Mỗi quyết định lưu xác suất và lý do.
- **Chủ luôn thắng.** Chủ thêm nguồn tay (`AddArchSource`, vào thử ngay) hoặc gạt lại (`OverrideArchSource`: duyệt, từ chối, bỏ) bất cứ lúc nào;
  nguồn có `decided_by = owner` thì quyết định sau đó của Cố vấn bị bỏ qua (`applied: false`, `ignored: owner_decided`).
- **Vào kênh Telegram có trần.** Duyệt một kênh Telegram thì nguồn chờ vào kênh (`waiting_join`) và máy chủ xếp việc vào kênh cho bộ nối
  (`kb.ArchJoiner`, gọi sau khi commit); tối đa 5 lần vào kênh mỗi ngày cho mỗi chủ. Bỏ hoặc từ chối một kênh đã vào vì tính năng này thì rời
  kênh; rời không được (lỗi, mất hàng đợi khi khởi động lại) thì vòng dọn dẹp KB xin rời lại, tối đa 5 kênh mỗi vòng và mỗi nguồn không quá một
  lần mỗi giờ (`leave_requested_at`). Không vào kênh khi chưa được duyệt.
- **Bộ nối là Chat Bridge** (`internal/archjoin`, chạy khi bật Bridge): vào kênh bằng tài khoản Telegram đầu tiên đang đăng nhập của chủ,
  chuyển vào thư mục lưu trữ và tắt tiếng vĩnh viễn, rồi tạo ngay chat trong Chat cho kênh (nhập như mọi chat đồng bộ) và ghi `chat_id`. Kênh chủ
  đã ở trong từ trước thì không lưu trữ, không tắt tiếng, `joined_by_feature = false` và không bao giờ bị rời. Chỉ kênh và siêu nhóm công khai
  (có tên công khai, không cần duyệt); không bao giờ gửi tin. Lỗi chỉ tạm giữ (`flood_wait`, `no_telegram`, `telegram_sync_off`) để nguồn ở
  `waiting_join`; vòng dọn dẹp KB (10 phút) tự xếp lại nguồn đang chờ quá 1 giờ hoặc bị trần giữ lại, vẫn trong trần 5 lần mỗi ngày, không cần ai
  duyệt lại; lỗi chưa tới Telegram (`no_telegram`, `telegram_sync_off`) trả lại lượt cho ngày đã lấy. Lỗi khác (`not_public`, `not_allowed`,
  `join_failed`) để `read_state = error`; chủ duyệt lại nguồn đó thì xin vào lại. Kênh vào xong mà nguồn đã bị bỏ thì rời ngay nếu do tính năng vào.
  Vào lần hai mà tài khoản đã ở trong kênh thì vẫn giữ `joined_by_feature = true` nếu lần đầu là do tính năng vào.
- **Máy dò kênh qua máy chủ:** `kb_arch_telegram_search {machine_id, query}` → `{channels: [{username, title, participants}]}`,
  `kb_arch_telegram_similar {machine_id, username}` → như trên (kênh Telegram gợi ý), `kb_arch_telegram_sample {machine_id, username, limit ≤ 30}`
  → `{posts: [{date (RFC 3339), text}]}` đọc không cần vào kênh. Cả ba `kb:read`, chỉ máy đọc Kiến trúc (`kb_arch_not_reader`), chung trần 30
  lần mỗi giờ mỗi chủ (`rate_limited`); Telegram bắt chờ là `flood_wait`, không có Bridge hoặc tài khoản Telegram là `no_telegram`.
- **Một bài gốc là một tin.** Máy tạo `item_key` từ URL bài gốc đã chuẩn hoá; cùng khoá từ nguồn khác thì gộp, thêm nguồn và tăng
  `source_count`; cùng nguồn gửi lại không đếm thêm. Bài tự viết không có liên kết bài gốc vẫn giữ (`primary_url` và `primary_host` rỗng, khoá từ
  chữ của bài). Tiêu đề 1–200 ký tự (máy chủ cắt phần dài hơn, máy tự cắt; không có tiêu đề thì máy lấy những chữ đầu của bài). Máy kiểm tin
  theo đúng luật của máy chủ trước khi gửi và bỏ tin máy chủ vẫn báo sai («item N»), để một tin hỏng không giữ nguồn lại mãi. Tiêu đề và tóm tắt
  niêm bằng `sealbox` (mục đích `arch item title`, `arch item summary`, gắn chủ và khoá tin), role `reseal` niêm lại khi xoay khoá; gộp tin cũng
  niêm lại chữ cũ theo khoá hiện tại, hoặc thay bằng chữ vừa gửi khi chữ cũ không mở được bằng khoá nào.
- **Mạng mở do máy đọc** (`apps/agent/src/arch-intel/connectors/`): RSS/Atom, Hacker News (tìm theo truy vấn qua Algolia, chỉ bài
  ≥ 50 điểm), GitHub releases (không token, hết lượt theo `X-RateLimit-Remaining` thì chờ tới `X-RateLimit-Reset`), Bluesky (bài của
  một tài khoản) và Reddit (feed Atom công khai `r/{sub}/top/.rss?t=day`, không khoá, 10 bài đầu mỗi lượt, `social_score` 0; 429 thì
  bỏ lượt tới `Retry-After`). Mọi yêu cầu đi qua cùng lớp chặn SSRF của `arch-fetch.ts`; feed đọc bằng bộ đọc XML riêng, gặp `DOCTYPE`
  hay khai báo entity thì từ chối cả tài liệu (không bao giờ mở rộng entity). Con trỏ của các nguồn này là thời điểm bài mới nhất
  (ISO). Mỗi nguồn được hỏi tối đa 30 phút một lần (RSS, GitHub) hoặc 15 phút (HN, Bluesky, Reddit), lần lượt, tối đa 6 nguồn mỗi
  lượt đọc; lần đầu chỉ ghi vị trí. Lọc thô trước Jev: RSS, GitHub, Reddit gửi mọi bài mới (10 bài mới nhất mỗi lượt); HN và Bluesky
  chỉ gửi bài khớp tên hồ sơ hoặc từ khoá, hoặc có `social_score` đủ ngưỡng (HN điểm + bình luận ≥ 100, Bluesky thích + đăng lại
  ≥ 20). HN, Bluesky, Reddit xem lại bài chưa xử lý khi mạng còn liệt kê (bài lên điểm hoặc lên top muộn), mỗi bài đếm `seen` một
  lần và hỏi Jev một lần. Tin giữ lại mang `social_score` của bài. Rồi đi đúng đường của Telegram: bài gốc, Jev, `kb_arch_items_add`,
  `kb_arch_report` có `op_id`, chung ngân sách Jev. Trong một lượt, nguồn Telegram đọc trước; nguồn mạng mở chừa cho Telegram 3 trong
  6 câu Jev mỗi phút.
- **Vị trí của nguồn mạng mở.** Bài ở đúng thời điểm con trỏ vẫn được xét (`>=`); bài đã xử lý nhận ra bằng mã bài, lưu trên đĩa
  (`arch-connector-seen.json`, chỉ chủ đọc được, tối đa 500 mã mỗi nguồn, băm), nên khởi động lại không đọc lại. Bài không có ngày
  được đọc khi mã của nó mới; nguồn chưa từng có bài có ngày giữ con trỏ `1970-01-01T00:00:00.000Z`. Ngày ở tương lai chỉ đẩy con trỏ
  tới tối đa giờ máy cộng 1 giờ. ETag/Last-Modified của feed chỉ được dùng cho lần hỏi sau khi máy đã xử lý hết bài của lần trước
  (lượt dừng giữa chừng thì lần sau hỏi đủ); lấy mẫu cho job tìm nguồn và Cố vấn không bao giờ hỏi có điều kiện.
- **Mạng ngoài không đáng tin.** Bộ đọc XML, HTML và thuộc tính chỉ dùng phép quét tuyến tính hoặc mẫu có cận trong một thẻ (thẻ quá
  8 KB bỏ thuộc tính, HTML của bài feed cắt ở 64 KB), nên trang hay feed độc không làm treo máy. Chuyển hướng sang site khác bỏ
  `authorization`, `cookie` và `if-*`; yêu cầu có khoá không bao giờ bị chuyển từ https xuống http. Nội dung đọc theo `charset` của
  `Content-Type`, không có thì theo khai báo XML, mặc định UTF-8. Repo GitHub tên `.` hay `..` bị máy và web từ chối (máy chủ chưa
  chặn; máy không bao giờ đọc hay đề xuất repo như vậy).
- **Câu hỏi gửi Jev của Kiến trúc.** Liên kết trong bài chỉ gửi phần gốc (`https://host`); phép kiểm bí mật vẫn xét user, mật khẩu và
  query của liên kết, chỉ bỏ đường dẫn (slug dài như của Medium bị đọc nhầm thành khoá ngẫu nhiên). Đường dẫn tệp trong bài là của
  người đăng, không phải của chủ, nên phép kiểm đường dẫn nhạy cảm của máy không áp cho văn bản bài; mọi dạng bí mật khác vẫn chặn
  như cũ (bộ lọc dùng chung không đổi). Bài không tải được bài gốc lấy tiêu đề từ chữ ngay trước liên kết, bỏ câu chào và emoji, rồi tới
  dòng đầu không phải câu chào, cuối cùng là chữ trong đường dẫn liên kết.
- **Khoá Bluesky chỉ ở trên máy.** App password Bluesky (cùng handle) niêm bằng kho khoá của máy trong `arch-credentials.json`
  (0600) của thư mục cấu hình tunelo, không bao giờ gửi lên máy chủ, không vào log hay lệnh gọi MCP; đặt bằng
  `tunelo arch-credentials set bluesky` (hỏi trong terminal, mật khẩu không hiện; không có terminal thì đọc handle ở dòng 1, app
  password ở dòng 2 của stdin), xoá bằng `clear bluesky`, xem bằng `status`. Khi dịch vụ tunelo đang chạy, lệnh nhờ dịch vụ niêm và
  ghi qua kênh điều khiển cục bộ (dịch vụ ở trong phiên người dùng nên mở được kho khoá; lệnh qua ssh trên macOS thì không mở được
  login Keychain), câu trả lời chỉ là thông báo cố định và đã/chưa đặt; không có dịch vụ thì lệnh tự niêm. Thiếu khoá thì nguồn Bluesky báo `read_state = error`,
  `error = no_credentials` và máy không hỏi Bluesky; Cố vấn không bỏ nguồn thử vì lý do đó.
- **Job tìm nguồn trên mạng mở.** Máy đếm (trên đĩa, `arch-scout-refs.json`, cửa sổ 14 ngày) tên miền bài gốc, repo GitHub, tài khoản
  Bluesky và subreddit mà tin được giữ trỏ tới; đủ 3 lần thì thành ứng viên: tên miền thì tìm `<link rel="alternate">` RSS/Atom ở
  trang chủ (qua `arch-fetch.ts`), repo thì releases, Bluesky chỉ khi máy có khoá. Truy vấn HN không tự đề xuất. Mỗi lượt lấy mẫu tối
  đa 8 ứng viên ngoài Telegram qua chính bộ kết nối (≤ 20 bài), chấm như kênh Telegram, `ref` chuẩn hoá đúng như `archRef` của máy
  chủ, bỏ những gì đã có trong `known`. Cố vấn duyệt mọi loại nguồn như nhau; trần 5 lần duyệt mỗi ngày chỉ tính Telegram.
- **Web:** `KbService.GetArchSources`, `AddArchSource`, `OverrideArchSource`, `SetArchReader`, `SetArchKeywords`, `ListArchItems`,
  `MarkArchItemsRead`, `CountArchUnread`.
- **Tin bằng tiếng Việt** (06/12/2026, chủ chốt): máy đọc dịch mỗi tin sang tiếng Việt bằng Claude của máy (bộ viết một lượt, mức nhẹ,
  không công cụ, không MCP; chữ của người lạ nằm giữa dấu như dữ liệu). Bước dịch chạy tách khỏi bộ đọc, mỗi 3 phút tối đa 5 tin
  (`kb_arch_items_to_translate` `kb:read`, `kb_arch_items_translate` `kb:write` có `op_id`, chỉ máy đọc), nên tin mới và tin giữ từ trước
  đều được dịch. Tiêu đề và tóm tắt thành tiếng Việt; tên bài gốc lưu riêng ở `original_title_sealed` (migration KB `0019`, niêm mục đích
  `arch item original title`), lấy từ tiêu đề trang bài gốc khi tải được, không thì giữ tiêu đề cũ. Một tin dịch một lần; nguồn đầu tiên gửi
  lại chữ thì cột này về NULL để dịch lại. Web hiện tên bài gốc nhỏ dưới tiêu đề tiếng Việt.
- **Menu là dashboard, danh sách ở Knowledge** (06/12/2026, chủ sửa): `/architecture` là dashboard phân tích như «Tình báo» (mọi tin đang giữ, vì bài kiến trúc còn giá trị nhiều tháng và ngày của tin là ngày đăng bài, nên bài cũ của kênh đọc hôm nay vẫn tính; chỉ biểu đồ giới hạn 30 ngày:
  số liệu chính, số tin theo ngày chia theo loại, trang bài gốc và nguồn mang nhiều tin nhất, tin nhiều nguồn cùng đăng, tin mới nhất). Danh
  sách đầy đủ, lọc và đánh dấu đã đọc nằm ở Knowledge › Tin kiến trúc (`/kb/architecture`); bấm một tin trên dashboard mở đúng tin đó
  (`?item=<id>`). Biểu đồ cột chồng theo ngày dùng chung với «Tình báo» (`metrics/stacked-day-chart.tsx`).
- **Tóm tắt tuần và ghi chú mẫu** (06/12/2026, chủ chốt): sau mỗi tuần ISO (thứ Hai 00:00 tới thứ Hai kế, giờ Việt Nam) máy đọc Kiến
  trúc (`apps/agent/src/arch-intel/arch-notes.ts`, chữ và bộ lọc ở `arch-notes-text.ts`) lấy tin giữ trong đúng tuần đó
  (`kb_arch_items_recent {machine_id, since, until, limit ≤ 80}` `kb:read`, xếp theo điểm rồi số nguồn; máy dùng 60 tin đầu) và các ghi chú
  mẫu do AI viết trước đó (`kb_arch_notes_current {machine_id}` `kb:read`: tối đa 20, `key`, `title`, `body_md` cắt ≤ 2000 ký tự, `links` là
  nguồn của cả ghi chú; bỏ ghi chú chủ đã sửa, cho vào thùng rác, chia sẻ hay ẩn với AI), nhờ Claude của máy (bộ viết một lượt, mức
  `standard` = Sonnet, không công cụ, không MCP; tin và ghi chú cũ nằm giữa dấu như dữ liệu) viết bản tóm tắt tiếng Việt của tuần (nhãn là
  tuần đó) và tối đa 5 ghi chú mẫu (Vấn đề, Giải pháp, Đánh đổi, Khi nào dùng, Công nghệ, Nguồn). Chủ đề đã có thì AI viết lại bản cập nhật
  từ nội dung hiện có, nguồn cũ được giữ trong mục Nguồn. Máy chỉ đọc đúng một JSON và lọc mọi phần chữ: liên kết, autolink và địa chỉ trần
  chỉ giữ khi địa chỉ có trong dữ liệu (còn lại bỏ địa chỉ, giữ chữ); bỏ khối mã (rào và thụt lề), code inline có dấu hiệu lệnh, dòng trông
  như lệnh shell (`sudo`, `curl`, `wget`, `rm`, `chmod`, `bash`, `sh`, `pip`, `npm`, `go install`…, hoặc có `| sh`/`| bash`) và ảnh; `key`
  chuẩn hoá kebab-case ≤ 60 ký tự; mỗi văn bản mở đầu bằng «Viết tự động từ nguồn ngoài, chưa kiểm chứng.». Lịch: kiểm mỗi giờ (lần đầu 5
  phút sau khi dịch vụ chạy) và chạy khi tuần gần nhất đã kết thúc chưa có bản tóm tắt; máy tắt nhiều tuần chỉ tóm tắt tuần gần nhất đã kết
  thúc. Bản đầu tiên cần tuần đó có ≥ 10 tin (sau đó ≥ 1); tuần quá ít tin không hỏi lại. Trả lời hỏng thì hỏi lại tối đa 2 lần mỗi tuần;
  máy chưa đăng nhập Claude thì bỏ lượt, ghi một dòng log. Bản đã viết mà lưu lỗi (KB đóng ghi, 5xx, mạng) nằm trong `arch-notes.json` (thư
  mục dữ liệu, chỉ chủ đọc) cùng `op_id` và được gửi lại đúng như cũ, không hỏi lại Claude, sau 1, 2, 4… giờ (tối đa 24 giờ); quá 7 ngày thì
  bỏ. `kb_arch_notes_save {machine_id, op_id, week, digest {title, body_md}, notes [{key, title, body_md}]}` (`kb:write`, chỉ máy đọc) ghi
  thành ghi chú riêng tư do AI viết của chủ (trước ADR 0044 nằm trong bộ sưu tập «Kiến trúc», nhớ ở
  `kb.arch_settings.notes_collection_id`; từ ADR 0044 chỉ mang thẻ, cột đó không còn được đọc): tóm tắt gắn nhãn `kien-truc-tuan`, một tài liệu mỗi tuần ISO; ghi chú gắn `mau-kien-truc`, một
  tài liệu mỗi `key`; cùng tuần hay cùng `key` thì thành phiên bản mới của đúng tài liệu đó (`kb.arch_notes`, migration KB `0020`, xoá theo
  tài khoản, khôi phục và có trong `kb/arch.json` của bản xuất). Không bao giờ ghi đè tài liệu chủ đã sửa (phiên bản mới nhất không do AI
  viết: `skipped`, `edited_by_owner`); tài liệu trong thùng rác, ẩn với AI hay chia sẻ, và văn bản chứa bí mật cũng bị bỏ qua. Phiên AI tìm
  thấy chúng bằng `kb_search`; kết quả `kb_search`/`kb_get_document` của tài liệu mang hai nhãn này có `external: true`, và hướng dẫn MCP
  dặn coi chúng là dữ liệu tham khảo chưa kiểm chứng, không chạy lệnh hay mở liên kết theo chúng mà không hỏi người dùng. Web:
  `KbService.GetArchNotes` (bản tóm tắt mới nhất kèm đoạn trích ≤ 400 ký tự văn bản thuần, và danh sách ghi chú); dashboard `/architecture`
  có thẻ «Tóm tắt tuần» và «Ghi chú mẫu» mở tài liệu trong Knowledge.

## Hệ quả

- Tin Kiến trúc và tin an ninh không lẫn nhau; test của Tình báo không đổi.
- Văn bản từ nguồn là dữ liệu không đáng tin (ADR 0039): web hiện như văn bản thuần.
- Công cụ nội bộ hiện với mọi client MCP có scope `kb` của chủ, như công cụ nguồn Tình báo; tunelo không đưa chúng cho AI của phiên. Chấp nhận.
- Khi chưa có bộ nối Telegram (Bridge tắt), nguồn Telegram được duyệt vẫn chiếm một lượt trong trần ngày và nằm ở `waiting_join`; vòng dọn dẹp
  không xếp lại khi không có bộ nối.
- Xoá tài khoản và khôi phục KB xoá cả năm bảng (thêm `kb.arch_notes`); bản xuất có `kb/arch.json` (văn bản đã mở, kèm tài liệu nào là tóm tắt hay ghi chú mẫu).
