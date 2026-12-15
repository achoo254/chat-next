# ADR 0036: Bảng số liệu (metric boards)

Trạng thái: **bị thay thế bởi [ADR 0049](./0049-remove-metric-boards.md)** (15/12/2026: module đã gỡ hẳn). Đã chấp nhận 03/12/2026. Thay một phần bởi [ADR 0044](./0044-intel-bot-and-lean-knowledge.md): từ 07/12/2026 bảng chỉ còn
nguồn nhóm chat; các phần về nguồn tệp, webhook và nhập tay (phase 5, 6) dưới đây chỉ còn là lịch sử. Dựa trên [ADR 0028](./0028-ai-in-conversation.md) (AI chỉ chạy trên máy tunelo của người dùng),
[ADR 0035](./0035-knowledge-base-in-chat.md) (Knowledge Base trong Chat) và [ADR 0016](./0016-account-deletion-at-idp.md) (xoá tài khoản ở IdP).
Phase 1 chỉ có nền: schema, cờ bật, quản lý bảng; đọc số, giao diện và phân tích AI đến ở các phase sau.

## Bối cảnh

Người dùng theo dõi vài con số định kỳ (doanh thu, số đơn, chi phí…) đang nằm rải rác trong tin nhắn của bot báo cáo, tệp bảng tính và hệ thống
khác. Họ muốn gom các con số đó thành bảng trong Chat, xem xu hướng, nhận cảnh báo khi một nguồn im lặng, và nhờ AI nhận xét theo tuần, tháng. Dữ
liệu này có thể là dữ liệu nhạy cảm, nên quyết định quan trọng nhất là cái gì được đọc, cái gì được lưu và cái gì được gửi cho AI. Đây
là những quyết định mà sửa về sau phải chuyển dữ liệu hoặc làm hỏng client.

## Quyết định

- **Mô hình:** mỗi người dùng có nhiều **bảng** (`boards`). Một bảng có các **nguồn** (`sources`, loại `chat | file | webhook | manual`), mỗi nguồn
  có **mẫu đọc** (`templates`, loại `text | sheet | keys`), các **chỉ số** (`metrics`, kỳ `day | week | month | quarter | point`, đơn vị, mục tiêu, quy
  tắc khi hai nguồn cho hai giá trị: `prefer_source | latest`), cách nối chỉ số với trường của mẫu (`metric_bindings`), và **giá trị** (`points`):
  mỗi chỉ số, nguồn và kỳ đúng một giá trị. Sửa tay một giá trị ghi lại vào `point_edits`. Phân tích AI (`analyses`) và gợi ý (`suggestions`,
  `new | watching | dismissed`) gắn vào bảng.
- **Module `internal/metrics`, schema `metrics`** trong DB `chat` (migration `0105`). Không có khoá ngoại từ `public` sang `metrics`; ngoài module
  `metrics` không chỗ nào truy vấn bảng của schema này (riêng việc xoá tài khoản gọi `metrics.EraseOwner`, và bộ dọn tệp của media bỏ qua tệp
  mà `metrics.file_versions` còn giữ, xem phase 5). Id là `bigserial`, theo ADR 0001.
- **Một lớp phạm vi theo chủ:** mọi truy vấn đi qua `boards.owner_id` = người gọi; mọi thứ dưới bảng chỉ tới được qua bảng của chính họ. Bảng của
  người khác là `metrics_not_found`, không bao giờ "có nhưng không phải của bạn". Người vận hành không có ngoại lệ.
- **Máy chủ chỉ đọc bằng mẫu cố định, không AI.** Người dùng dạy mẫu từ một tin hoặc tệp mẫu (chọn vùng nào là con số nào); máy chủ đọc các mục
  sau bằng đúng mẫu đó, tất định. Mục không khớp mẫu thành `unmatched`, không đoán.
- **Chỉ tin của bot thành số.** Trong chat nguồn, tin của người gửi không phải bot không bao giờ thành giá trị và không bao giờ tới AI.
- **Mục thô chỉ giữ tham chiếu:** `raw_items` lưu id tin, phiên bản tệp hay lần gửi webhook (`external_ref`) và SHA-256 (`digest`), không bao giờ
  lưu nội dung tin. Lỗi đọc là một từ mã, không chứa chữ của mục.
- **Bí mật của nguồn** (token webhook) niêm phong bằng gói `sealbox`, nằm ở `sources.secret_sealed`; không bao giờ trả cho client hay ghi log.
- **AI chỉ chạy trên máy tunelo** của người dùng (ADR 0028); máy chủ không chạy AI, không giữ key. AI chỉ nhận **chuỗi số đã tổng hợp theo chỉ số và
  kỳ** (tên chỉ số, đơn vị, kỳ, giá trị, mục tiêu, tên nguồn và giá trị từng nguồn) cùng ghi chú tay của chính chủ bảng (phase 7), không bao
  giờ nhận tin hay tệp gốc. Vì vậy chat đang **«ẩn với AI»** vẫn làm nguồn được: thứ
  tới AI chỉ là số đã tổng hợp, không phải nội dung chat.
- **Liên quan Knowledge Base:** mỗi phân tích lưu thành một tài liệu KB của chủ bảng; `analyses.kb_document_id` giữ UUID của tài liệu đó, không khoá
  ngoại (ADR 0035). **Hành Trình** sẽ dùng bảng số liệu làm ngữ cảnh ở phase sau, qua ADR hoặc mục bổ sung riêng.
- **Cờ bật:** `METRICS_ENABLED` (mặc định tắt) cộng danh sách `METRICS_OWNER_IDS` trong giai đoạn thử. Tắt, hoặc người dùng không trong danh sách,
  thì mọi RPC của `MetricsService` trả `metrics_disabled`, trừ `GetMetricsStatus` (trả `enabled: false` để client ẩn hết). Bật mà danh sách rỗng
  thì không ai dùng được.
- **Nguồn chat và bộ đọc (bổ sung 03/12/2026, phase 2).**
  - *Mẫu đọc văn bản* học từ một tin mẫu: người dùng đánh dấu số (offset UTF-16, ADR 0004); mỗi số thành một trường gồm **nhãn** (chữ trước số
    đầu tiên của dòng) và **khối** (dòng tiêu đề gần nhất phía trên), cả hai đã bỏ emoji, dấu đầu dòng và mọi từ có chữ số, nên mẫu không chứa
    giá trị và không đổi giữa các kỳ. Quy tắc đọc số tiếng Việt, tiêu đề, kỳ và quy đổi đơn vị nằm ở
    [`spec/metric-numbers`](../../spec/metric-numbers/SPEC.md), bản Go (`internal/metrics/reader`) và bản TypeScript (`packages/core`) cùng pass
    một bộ vector. Tin khớp khi đủ mọi nhãn bắt buộc; thiếu một phần là `unmatched` kèm nhãn thiếu, không có nhãn nào là `ignored`; không đoán.
    Cùng nội dung trong 10 phút là `duplicate`. Kỳ lấy từ tiêu đề nếu có, không thì từ thời điểm tin. Tỷ lệ so kỳ trước trong tin chỉ thành số
    khi người dùng gắn nó vào một chỉ số.
  - *Adapter* nhỏ (`Kind`, `Fetch(since)`, `Lookup(refs)`) tách nguồn khỏi lõi đọc, như adapter của bridge (ADR 0022, 0023); bộ lọc người gửi
    nằm ở adapter nên lõi không bao giờ thấy tin bị lọc. Nguồn chat đọc một chat mà chủ bảng đang là thành viên, như chủ bảng thấy; mặc định
    chỉ tin của bot (`users.is_bot`, hoặc `external_users.is_bot` cho bot của app khác qua bridge), hoặc người gửi chỉ định, hoặc từ khoá.
  - Bộ đọc theo outbox bằng con trỏ riêng (`outbox_cursors` `metrics`), được đánh thức sau mỗi commit; tạo nguồn thì đọc lùi 90 ngày (chọn
    được, tối đa 365), mỗi lượt tối đa 200 tin. Mỗi 5 phút mọi nguồn tự kiểm tin mới, tin sửa, tin xoá, bù cho khoảng trống của outbox.
  - Tin sửa được đọc lại: giá trị của chính tin đó bị ghi đè, mỗi thay đổi ghi vào `point_edits` với người sửa là nguồn
    (`edited_by_source`); giá trị tin không còn giữ thì bỏ. Tin xoá giữ giá trị, mục thô được đánh dấu «tin gốc đã xoá». Một kỳ chỉ một giá trị
    cho mỗi chỉ số và nguồn: tin mới hơn ghi đè tin cũ hơn, giá trị nhập tay không bao giờ bị ghi đè.
  - `Message.metric_read` (đã đọc n số, hoặc chưa khớp) chỉ có trong lịch sử mà chủ của nguồn đọc chat đó tải; thành viên khác của cùng chat
    không bao giờ thấy.
- **Danh mục chỉ số, xung đột, cộng dồn và cảnh báo (bổ sung 03/12/2026, phase 3).**
  - Mỗi chỉ số có kỳ, đơn vị, cách cộng dồn (`aggregate`: `sum` hoặc `last`), quy tắc khi nguồn khác nhau (`prefer_source` hoặc `latest`),
    mục tiêu, ngưỡng lệch giữa nguồn (mặc định 0,5%) và ngưỡng biến động (mặc định 30%). Đơn vị và kỳ chỉ đổi được khi chỉ số chưa có giá trị.
    Gắn hay đổi trường của mẫu cho chỉ số thì bỏ giá trị cũ của nguồn đó (giá trị nhập tay giữ nguyên) và nguồn đọc lại tin cũ.
  - Giá trị hiện của một kỳ theo quy tắc của chỉ số; hai nguồn lệch nhau quá ngưỡng ((lớn nhất − nhỏ nhất) / trị tuyệt đối lớn hơn) thì kỳ đó
    có một dòng trong `metrics.conflicts`, giữ đúng sau mỗi lần ghi; Tổng quan và bộ lọc «Lệch giữa nguồn» dùng bảng này.
  - Xem theo kỳ thô hơn kỳ của chỉ số thì cộng dồn theo `aggregate`; kỳ mịn hơn thì hiện kỳ của chính chỉ số. So kỳ trước, so cùng kỳ năm
    trước là phần trăm; kỳ trước bằng 0 thì là «mới», không bao giờ là vô cực. Luỹ kế năm tính từ 1/1. Phần trăm mục tiêu chỉ có khi kỳ xem bằng
    kỳ của chỉ số, hoặc chỉ số lấy giá trị cuối. Số cộng bằng số hữu tỉ chính xác, chỉ tỷ lệ phần trăm mới thành số thực.
  - Nhập tay và sửa tay ghi `point_edits` với người sửa là chủ bảng; nguồn không bao giờ ghi đè giá trị nhập tay.
  - *Ngày điền từ luỹ kế (bổ sung 03/12/2026, migration `0110`).* Chỉ số ngày cộng dồn (`day`, `sum`) có thể điền những ngày nó không có giá trị
    từ một chỉ số luỹ kế tháng (`day`, `last`) qua `metrics.fill_from`: giá trị ngày đó là luỹ kế của ngày trừ luỹ kế trước đó (luỹ kế gần nhất
    trong tháng cộng các giá trị ngày từ đó, đầu tháng là 0); ngày có cả hai thì luỹ kế của chính báo cáo thay tổng đã cộng. Báo cáo tuần chỉ có
    luỹ kế nên cả tuần dồn vào ngày của báo cáo, nhưng tổng tháng luôn đúng. Giá trị điền là `points.derived`, mang nguồn và tin của luỹ kế,
    được dựng lại mỗi khi một trong hai chỉ số đổi, nhường chỗ cho giá trị đọc được hay nhập tay cùng ngày, và mất khi chỉ số luỹ kế bị xoá.
    Chưa có ô chỉnh trên giao diện: đặt bằng dữ liệu, và giao diện chưa phân biệt ngày điền.
  - *Dòng chênh lệch để đối soát (bổ sung 03/12/2026, migration `0111`).* Số ngày và luỹ kế trong báo cáo không phải lúc nào cũng khớp nhau;
    cả hai được giữ nguyên. Một chỉ số ngày lấy giá trị cuối (`day`, `last`) đặt `metrics.gap_of` = chỉ số ngày có `fill_from` thì vào mỗi ngày
    có luỹ kế mang giá trị: tổng các giá trị ngày của tháng tới ngày đó (kể cả ngày điền) trừ luỹ kế. Dương là cộng ngày vượt luỹ kế. Giá trị
    là `points.derived`, dựng lại cùng ngày điền; xem theo tháng thì là chênh lệch tới luỹ kế cuối tháng.
  - Cảnh báo, mỗi lý do một dòng trong `metrics.alerts`, tự đóng khi hết lý do: nguồn im lặng quá `silence_after` (chưa đặt thì gấp đôi trung vị
    khoảng cách giữa các mục gần nhất, cần ít nhất 3 mục; nguồn chuyển `silent` rồi về `ok`); biến động: kỳ mới nhất của chỉ số lệch kỳ liền
    trước của chính nó từ ngưỡng trở lên (so tháng với tháng cho chỉ số theo tháng; điểm không có kỳ nên không xét); lỗi mẫu: hai mục gần nhất mà
    mẫu nhận ra đều không khớp hoặc sai đơn vị. Cảnh báo mới được đẩy một lần qua Web Push sẵn có, chỉ nói loại cảnh báo, không số, không tên
    bảng hay chỉ số; tắt được trong cài đặt bảng (`settings.alert_push`).
- **Giao diện web và điện thoại (bổ sung 03/12/2026, phase 4).**
  - Mục «Kinh doanh» trên thanh bên (và thanh trên của điện thoại), đường dẫn `/metrics/<bảng>/<thẻ>`, chỉ hiện khi `GetMetricsStatus` trả bật;
    câu trả lời cuối được nhớ theo tài khoản trên trình duyệt như Knowledge. Thẻ: Tổng quan, Số liệu, Phân tích, Nguồn dữ liệu, Chỉ số, Cài đặt;
    điện thoại dùng thanh dưới năm mục (Tổng quan, Số liệu, Phân tích, Nguồn, Thêm). Biểu đồ vẽ bằng SVG, không thêm thư viện.
  - «Thêm nguồn» là modal cỡ L bốn bước (loại, chọn và lọc, dạy mẫu, gán chỉ số), toàn màn hình một cột trên điện thoại. Xem thử đọc 20 tin gần
    nhất bằng bản TypeScript của bộ đọc (`packages/core`), cùng bộ vector với máy chủ (nhóm `templates` của `spec/metric-numbers`), nên thấy
    đúng những gì máy chủ sẽ đọc. Nguồn tạo ở cuối bước 2, mẫu ở cuối bước 3. Tệp, webhook và nhập tay có từ phase 5 và 6.
  - Trong hội thoại: chip dưới tin mà nguồn của chính người dùng đã đọc (`GetMetricMessageReads`, hỏi lại khoảng 1,5 và 6 giây sau khi có tin mới,
    không cần sự kiện realtime riêng), khối «Nguồn dữ liệu» trong thông tin nhóm và mục «Dạy mẫu từ tin này» trong menu tin.
  - Phân tích và đề xuất đã có RPC chỉ theo chủ (`ListMetricAnalyses`, `SetMetricSuggestionStatus`); «Phân tích lại ngay»
    (`RequestMetricAnalysis`) chỉ ghi `settings.analysis_requested_at`, máy tunelo của chủ sẽ đọc ở phase 7. Cài đặt bảng thêm nhịp phân tích,
    gửi vào chat riêng, báo nguồn im lặng (tắt thì không mở cảnh báo im lặng) và tạm dừng cả bảng.
  - Bấm thông báo cảnh báo mở `/metrics/<bảng>`. Bản xuất dữ liệu cá nhân có `metrics.json` (không có token webhook).

- **Nguồn tệp (bổ sung 03/12/2026, phase 5).**
  - Tệp tải lên qua kho tệp sẵn có của Chat (`MediaService`, loại tài liệu); mỗi lần tải là một phiên bản (`metrics.file_versions`, khoá ngoại
    tới `files`). Nguồn giữ **10 phiên bản mới nhất** (`MaxFileVersions`), bản cũ hơn bị bỏ khi có bản mới; bộ dọn tệp của media
    (`CollectFiles`) không xoá tệp mà một phiên bản còn giữ. Đây là ngoại lệ duy nhất cho quy tắc "ngoài module `metrics` không truy vấn schema
    `metrics`": một điều kiện `NOT EXISTS` trên `metrics.file_versions`.
  - Chỉ đọc `.xlsx` (thư viện `github.com/xuri/excelize/v2`) và `.csv` (thư viện chuẩn, tự nhận `;` hay `,` theo dòng đầu, bỏ BOM). `.xlsm` và
    mọi định dạng khác bị từ chối; macro không bao giờ chạy, ô công thức lấy giá trị đã lưu trong tệp, không tính lại. Giới hạn: 10 MB mỗi tệp,
    64 MB sau giải nén, 50 trang, 200.000 ô, 20.000 dòng, 200 cột.
  - Mẫu `sheet`: ô cố định (trang + ô A1) hoặc bảng (trang + dòng tiêu đề + các cột tìm **theo tên cột**, nên đổi thứ tự cột vẫn đọc đúng; có cột
    ngày thì mỗi dòng là một kỳ, không thì cột cho số cuối). Tên cột so như nhãn của mẫu văn bản (bỏ hoa thường, emoji, dấu). Thiếu cột hay ô là
    `unmatched` kèm tên cột thiếu. Số trong ô chữ đọc bằng quy tắc số tiếng Việt chung; ô ngày nhận số ngày của Excel hoặc chữ như 30/11/2026.
  - Mục thô của tệp là `file:<id phiên bản>`, giữ thêm danh sách ô đã đọc (`raw_items.cells`, tối đa 500) để «Xem gốc» tô đúng ô; digest là
    SHA-256 của tệp, nên tải lại đúng tệp cũ trong 10 phút là `duplicate`. Tuỳ chọn «Đọc lại khi có bản mới» (`config.read_on_new`): bật thì
    bản mới được đọc ngay, tắt thì chỉ đọc khi người dùng bấm. Phiên bản không bao giờ đổi, nên lượt kiểm 5 phút không đọc lại tệp; chỉ đọc lại
    khi có mẫu mới.
  - Nhắc im lặng dùng cảnh báo của phase 3; nguồn tệp, webhook và nhập tay đặt được ngưỡng riêng (`silence_after`, 1 đến 365 ngày).
- **Nguồn webhook và nhập tay (bổ sung 03/12/2026, phase 6).**
  - Mỗi nguồn webhook có URL riêng `POST /hook/m/<id 12 ký tự>/<token 32 ký tự>`, dưới `/hook/` nên dùng chung location, rate limit và giới hạn body
    của nginx với webhook của nhóm. Token niêm phong bằng `sealbox` (mục đích `metric webhook token`, AAD gắn id) để chủ xem lại URL; so token
    theo thời gian hằng. «Đổi URL» thay token, URL cũ trả 404 ngay. Role `reseal` niêm phong lại token khi xoay `SESSION_KEY`.
  - Thân tối đa 64 KiB. JSON `{"<khoá>": số, "period"?: "YYYY-MM-DD" | "YYYY-MM" | ngày kiểu 30/11/2026}` đọc theo mẫu `keys` (khoá chủ khai báo,
    đơn vị của số trần); số dạng chữ đọc bằng quy tắc tiếng Việt. Văn bản thường đọc bằng mẫu văn bản dạy từ một bản mẫu người dùng dán vào (bản mẫu
    không lưu). Thân không đọc được (JSON hỏng, kỳ sai, giá trị không phải số, quá 64 KiB) trả 400 hoặc 413 và vào `webhook_dead_letters` (tối đa
    16 KiB đầu của thân, giữ 30 ngày, có hạn mức riêng 1/giây, burst 20). Hạn mức mỗi URL 10 yêu cầu/giây, burst 100 (như webhook của nhóm), quá thì
    429. Nguồn hay bảng tạm dừng trả 403. Nội dung webhook không được lưu; mục thô `wh:<ngẫu nhiên>` chỉ giữ SHA-256, nên không đọc lại được khi
    có mẫu mới.
  - Nguồn nhập tay: số nhập cho một chỉ số và kỳ (`SetMetricPoint`, như mọi nguồn) hoặc ghi chú không có số gắn vào một kỳ (và chỉ số nếu chọn),
    để AI đọc kèm số liệu ở phase 7 (`metrics.notes`, tối đa 2.000 ký tự). Mỗi số nhập tay, mỗi ghi chú thêm hay xoá có một dòng trong
    `metrics.entry_log`; xoá ghi chú vẫn giữ dòng nhật ký.
  - Giấy phép thư viện mới (repo chưa có danh sách giấy phép cho Go): excelize, `xuri/efp`, `xuri/nfp` là BSD-3-Clause;
    `richardlehane/mscfb`, `richardlehane/msoleps` là Apache-2.0; `tiendc/go-deepcopy` là MIT.

- **Phân tích AI theo tuần và tháng (bổ sung 03/12/2026, phase 7).**
  - Máy chủ không chạy AI (ADR 0028). Máy tunelo được chọn của chủ (như hộp thư: máy gửi báo cáo dùng AI trong 2 ngày gần nhất, không thì máy
    đăng ký sớm nhất còn sống) hỏi `ListMetricsAnalysisJobs` mỗi 10 phút: các bảng không tạm dừng, nhịp tuần/tháng, lần chủ bấm «Phân tích lại
    ngay» và kỳ đã phân tích gần nhất. Máy khác nhận `chosen = false`. Lịch nằm ở máy: tuần vừa xong từ 07:00 thứ Hai, tháng vừa xong từ 07:00
    ngày 1 (giờ Việt Nam); máy tắt lúc đó thì làm bù khi bật lại trong 3 ngày, quá thì bỏ kỳ đó. Yêu cầu «Phân tích lại ngay» (mới hơn bản phân
    tích ghi gần nhất, trong 3 ngày) chạy lại tuần vừa xong, hoặc tháng với bảng chỉ bật tháng.
  - Mỗi bản phân tích là một lượt AI chỉ đọc như trợ lý trả lời: vé MCP chỉ gọi được bốn tool `metrics_boards`, `metrics_series`,
    `metrics_alerts`, `metrics_suggestions` của Chat (chỉ số, tên, cảnh báo, đề xuất và ghi chú tay; không bao giờ nội dung tin, tệp hay thân
    webhook, không id dẫn tới chúng), tối đa 8 lần gọi, giới hạn thời gian, câu trả lời kiểm bằng zod và che bí mật. AI là AI đầu tiên của máy
    chạy được lượt chỉ đọc và đang đăng nhập (lớp provider, không gọi tên AI nào); tuần dùng mức `standard`, tháng mức `strong`.
  - **Không có số bịa:** trước khi gửi, mọi con số trong bài và đề xuất phải có trong kết quả tool của lượt đó, hoặc là chênh lệch hay phần trăm
    giữa hai giá trị của cùng một chỉ số (kể cả mục tiêu), làm tròn như bài viết; ngày, năm, số thứ tự danh sách và số đếm đến 10 không tính.
    Có số lạ thì chạy lại một lượt kèm danh sách số lạ; vẫn còn thì gửi kèm `needs_review` và web hiện «Cần xem».
  - `PostMetricsAnalysis` (machine secret, chỉ bảng của chủ máy): một bản cho mỗi bảng, loại và kỳ (chỉ mục duy nhất, migration `0110`); gửi
    lại thì `stored = false`, trừ khi chủ yêu cầu phân tích lại sau khi bản đó được ghi (khi đó thay bản cũ: tài liệu được thêm phiên bản, đề
    xuất «mới» của lần trước bỏ đi, đề xuất đang theo dõi hay đã bỏ qua giữ nguyên). Đề xuất trùng một ý chủ đã bỏ qua (so theo chữ, bỏ hoa
    thường và dấu câu) không bao giờ được lưu lại. Bài Markdown (tối đa 40.000 byte) thành tài liệu Knowledge do AI viết, gắn thẻ là tên
    bảng (trước ADR 0044 là bộ sưu tập cấp cao nhất mang tên bảng); Knowledge đang khoá ghi hay bài có bí mật thì bản phân
    tích vẫn lưu, không kèm tài liệu. Bật `analysis_to_chat` thì Trợ lý gửi chủ một tin trong chat riêng: tiêu đề, tối đa 3.000 ký tự đầu của
    bài, «Cần xem» nếu có.

## Hệ quả

- Xoá tài khoản (ADR 0016) xoá mọi bảng của tài khoản đó cùng mọi thứ bên dưới, trong cùng transaction xoá dữ liệu cá nhân, kể cả khi
  `METRICS_ENABLED` đang tắt.
- Migration xuống từ chối chạy khi còn bảng nào: đi xuống không bao giờ xoá số liệu (`0108` khi còn phiên bản tệp hay mẫu `keys`, `0109` khi
  còn nguồn webhook, ghi chú, nhật ký nhập hay yêu cầu bị từ chối).
- Mở thêm loại nguồn, loại mẫu hay kỳ mới là migration nới ràng buộc `CHECK`; client cũ phải bỏ qua giá trị lạ.
- Muốn gửi cho AI thứ gì khác số đã tổng hợp và ghi chú tay của chủ bảng (ví dụ trích tin) cần ADR mới.

## Thay đổi an toàn

Chỉ thêm migration mới; bản Chat trước vẫn chạy với schema mới. Đổi phạm vi theo chủ, quy tắc "chỉ tham chiếu" của mục thô hay dữ liệu gửi cho AI
cần ADR mới.
