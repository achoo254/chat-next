# ADR 0032: Trợ lý trả lời và hồ sơ Danh bạ

Trạng thái: **đã chấp nhận** (29/11/2026). **Thay một phần bởi [ADR 0046](./0046-reply-drafts-in-ai-panel.md)** (10/12/2026): thẻ phân tích, lượt chạy, việc còn mở, nhắc việc, vai đoán, mẫu giọng văn và trần ngày đã gỡ, bảng của chúng đã xoá (migration 0117); còn hồ sơ Danh bạ và lời dặn của chat. Cách ghi kết quả và hồ sơ mà không đè lên nhau: [ADR 0033](./0033-contact-profile-versions.md). Tên người trong chữ AI viết: [ADR 0034](./0034-name-marks.md).

## Bối cảnh

Người dùng trả lời tin công việc Telegram ngay trong Chat. Để trả lời đúng, họ phải nhớ người hỏi là ai, đọc lại bối cảnh và tra dữ kiện ở nhiều
nơi. Server không trả phí AI thay người dùng.

## Quyết định

- **Chỉ chạy khi chủ mở chat, và chỉ với Telegram.** Không có hàng đợi hay vòng chạy nền gọi AI. Chat Zalo và chat ẩn với AI bị server từ chối
  (`server/internal/replyassist/rules.go`), không chỉ bị web ẩn nút.
- **AI chạy ở máy tunelo mà web chọn, bằng tài khoản Claude của máy đó.** Web gửi frame `ChatAnalyze` mã hoá đầu cuối; máy gọi `BeginChatAnalysis`,
  chạy một lượt `claude -p`, rồi gọi `PutChatAnalysis`. Server giữ kết quả để mọi thiết bị xem lại được khi máy tắt. Bản máy tối thiểu là tunelo 3.46.0.
- **Gợi ý nằm ngoài vùng cuộn của cuộc trò chuyện với AI** (sửa 30/11/2026). Panel có một thanh gợi ý cố định; mở ra thì gợi ý tạm thay cuộc trò
  chuyện, nên không có hai vùng cuộn lồng nhau. Gợi ý tự mở khi mở panel nếu có tin mà chủ chưa trả lời và chưa hỏi AI từ lúc tin đến (thiết bị tự
  nhớ lần hỏi); gửi câu hỏi thì thu lại, kết quả mới chỉ đánh dấu trên thanh. Nút phân tích và trạng thái nằm cố định trên đầu gợi ý; nút không bấm
  được luôn có lý do bên cạnh. Mất kết nối giữa chừng thì báo chưa rõ kết quả.
- **AI không bao giờ gửi tin.** Bấm nháp chỉ đưa chữ vào ô soạn; người dùng tự gửi.
- **Lượt chạy chỉ có công cụ đọc, theo danh sách tên cố định.** Vé MCP chỉ đọc của tunelo từ chối mọi tool ngoài danh sách (không suy từ danh sách
  tool ghi); Claude Code chạy không có tool sẵn có, không nạp cấu hình người dùng hay dự án, và chỉ dùng MCP của lượt đó. Tin nhắn là dữ liệu không
  tin cậy: hàng rào là danh sách tool, không phải lời dặn cho AI.
- **Nguồn tra cứu chỉ là dữ liệu của hệ sinh thái** (sửa 30/11/2026): chat, Knowledge Base (kể cả bộ nhớ), Hành Trình và Localman, tất cả qua vé
  chỉ đọc. Không tra hệ thống công việc (GitLab, repo, hệ thống quản trị, cổng KPI), nên máy không giữ khoá nào và không cần cấu hình gì.
- **Câu hỏi cần repo dự án thì trao cho AI của repo đó.** Khi câu trả lời cần mã, log hay lịch sử của một dự án, kết quả có thêm prompt soạn sẵn
  (`repo_prompt`). Chủ chép prompt sang AI đang làm trong repo, dán câu trả lời vào ô trong thẻ rồi phân tích lại (tốn một lượt); phần dán đi qua
  `ChatAnalyze.context`, được coi là dữ liệu không tin cậy như tin nhắn, và lưu trong kết quả (`pasted_context`) để thiết bị khác thấy.
- **Chọn model theo mức cần thiết:** Opus cho "Phân tích kỹ", người hỏi là sếp hoặc chat mức `now`, khi còn lượt; còn lại dùng Sonnet. Mặc định
  60 lượt mỗi ngày (giờ Asia/Saigon), trong đó tối đa 15 lượt Opus; sửa được trong cài đặt và do server đếm.
- **Cài đặt theo chat** (bổ sung 30/11/2026). Mặc định (riêng cho chat cá nhân và nhóm) và từng chat chọn «Tự động khi mở chat» hoặc «Chỉ khi tôi bấm»,
  cùng model: tự chọn như trên, luôn Sonnet, hoặc ưu tiên Opus; «Phân tích kỹ» luôn yêu cầu Opus. Server tính giá trị áp dụng và chọn model; web không
  tự gọi máy khi chat đặt «Chỉ khi tôi bấm». Giá trị `UNSPECIFIED` khi lưu mặc định nghĩa là giữ nguyên, để web cũ lưu trần không xoá cài đặt mới.
- **Lời dặn của chat không cấp quyền.** Trong prompt của thẻ, lời dặn đứng dưới luật bắt buộc và trên Danh bạ, giọng mẫu; mỗi dòng đều được trích dẫn.
  Trong khung AI (mọi app), mỗi câu hỏi kèm lời dặn đọc từ server ngay lúc gửi và chỉ áp dụng cho câu đó, nên sửa hay xoá ở thiết bị khác có tác dụng
  ngay. Lệnh bắt đầu bằng `/` đi một mình. Chưa đọc được lời dặn lần nào thì không gửi câu hỏi; đọc lỗi về sau thì dùng bản đọc gần nhất. Phiên mở
  từ AI Agent và tin được đẩy vào phiên không kèm lời dặn.
- **Hồ sơ Danh bạ tách khỏi `contacts`.** `contacts` quyết định quyền riêng tư; `contact_profiles` là ghi chú riêng của chủ, gắn với từng tài khoản
  Telegram hoặc Zalo. Không nối danh tính giữa hai app. AI chỉ bổ sung hồ sơ và việc còn mở cho người Telegram đã có trong Danh bạ.
- **Tên hiển thị của hồ sơ Telegram được đặt vào danh bạ Telegram thật của chủ** (sửa 02/12/2026, chủ sở hữu chọn; thay một phần ý «hồ sơ không đổi
  danh bạ» ở trên, chỉ cho tên hiển thị và chỉ Telegram). Lưu hồ sơ mà tên khác tên hiện tại của người đó thì cùng transaction ghi một dòng outbox
  `contact_rename`; bridge gọi `contacts.addContact` (chỉ tên, không số điện thoại, `add_phone_privacy_exception` luôn tắt) rồi đổi tên người đó trong
  Chat. Chủ sở hữu chọn thêm **mọi** người có hồ sơ (02/12/2026): người chưa có trong danh bạ Telegram sẽ được thêm vào, nên các quyền riêng tư chủ
  để cho «Danh bạ của tôi» (lần truy cập, ảnh, cuộc gọi, có thể cả số điện thoại tuỳ cài đặt của chủ) áp dụng cho họ.
  Dòng này thuộc tài khoản, không thuộc chat: nó chỉ đi nhờ một chat đã đồng bộ (ưu tiên chat riêng với người đó), không bị hướng của chat đó chặn,
  và lỗi hiện ở danh sách sự cố của tài khoản. Bridge tìm người đó trong chat mang dòng (chat riêng, hoặc danh sách thành viên nhóm), chỉ đọc lại
  toàn bộ danh sách hội thoại tối đa một lần mỗi 10 phút; vẫn không thấy thì dòng lỗi, không thử lại. Xoá hồ sơ không gỡ tên khỏi Telegram.
  Zalo không có lệnh đặt biệt danh nên không đổi gì. Code: `server/internal/chat/outbox_contacts.go`, `server/internal/bridge/engine/contact_rename.go`.
- **Ẩn chat với AI có tác dụng cả với những gì AI đã rút ra từ chat đó.** Phân tích và kết quả nháp bị xoá. Hồ sơ ghi các chat nguồn của tóm tắt và
  chủ đề: khi một chat nguồn đang ẩn, chúng không được gửi cho AI và AI không sửa chúng; chủ vẫn xem được, bỏ ẩn thì dùng lại. Xoá một chat đang ẩn
  không mở lại chúng cho AI. Việc còn mở của chat
  đã ẩn cũng không được gửi. Không truy được chat khác mà AI đọc thêm trong một lượt.
- **Yêu cầu phân tích lại khi chưa có tin mới sẽ thay bản cũ.** Lượt bắt đầu trước khi bản đang lưu được ghi thì bị bỏ khi về muộn, trừ khi nó là
  lượt phân tích kỹ và bản đang lưu thì không.
- **Mỗi lượt đọc lại 60 tin gần nhất và mọi tin mới** (sửa 01/12/2026, cần tunelo 3.52.0). Không chỉ đọc tin mới, vì câu như «ok, làm cách 2» cần các tin
  trước nó. Ngoài các tin mới, lượt đọc lại ít nhất 20 tin cũ ngay trước đó nếu còn chỗ. Tối đa 400 tin và khoảng 120.000 ký tự; chat chưa có bản phân
  tích nào thì chỉ đọc 60 tin. Phần code là `server/internal/replyassist/reading.go`.
  - **Server chọn đoạn tin, tunelo đọc đúng các đoạn đó** (`spans`), vì người được dùng mã tên ([ADR 0034](./0034-name-marks.md)) được chọn từ chính các tin này.
    Tunelo đọc thiếu tin nào thì cả lượt lỗi, vì kết quả sẽ khiến tin đó bị coi là đã đọc.
  - **Tin mới nhiều quá mức thì đọc phần mới nhất, rồi lưu và báo phần chưa đọc.** Khoảng chưa đọc được lưu cùng bản phân tích; lượt sau dùng chỗ còn lại để
    đọc tiếp từ tin mới về tin cũ. Khoảng này không tự làm AI chạy. Thẻ ghi khoảng đó từ lúc nào đến lúc nào, và prompt dặn AI không coi như đã đọc. Chỉ lưu
    một khoảng: nếu lượt sau lại dư tin, khoảng mới bao cả phần đã đọc ở giữa. Vì vậy AI có thể đọc lại, nhưng không bỏ sót. Thẻ vì thế ghi «chưa đọc hết».
  - **`seq` không lớn hơn mốc cũ chưa chắc đã được đọc.** Khi cần biết, phải kiểm cả khoảng chưa đọc trước lượt (`was_unread_*`), như phần bỏ việc trùng đang làm.
  - **Tin đọc bù không phải tin đang chờ.** Câu hỏi trong đoạn đọc bù có thể đã được trả lời, nên có nhãn riêng (`caught_up_seqs`). Nhãn này không
    chọn model và không chọn tin để trả lời. `pending_seqs` chỉ gồm tin sau mốc cũ. Prompt nói rõ tin nào là tin đọc bù, kể cả khi đoạn đó nối liền với các tin gần nhất.
  - Kết quả không được vượt mốc server đã giao (`reply_run_contexts.through_seq`). Lượt do bản server trước tạo không có mốc này, nên mọi tin sau
    bản phân tích đang lưu bị coi là chưa đọc.
  - Tunelo cũ chỉ đọc 60 tin. Server biết điều đó, nên vẫn lưu đúng khoảng chưa đọc.
- **Bạn nhắn thêm sau lần phân tích thì thẻ báo, không tự chạy AI.** Server trả `owner_wrote_since`, nên tin gửi từ thiết bị hay app khác cũng được tính.
- **Nhắc việc quá hạn và cảnh báo trần không dùng AI**: server gửi theo thời gian qua chat của bot hệ thống.

## Phương án đã bỏ

- Chạy AI ở server: server phải trả phí AI.
- Tra thẳng GitLab, repo local, hệ thống quản trị và cổng KPI (bản đầu, 29–30/11/2026): máy phải giữ khoá công việc, cần hàng rào riêng cho
  từng nguồn (che tệp bí mật, quyền thư mục macOS, hook cho MCP gọi thẳng) mà vẫn không chắc an toàn; AI của repo trả lời tốt hơn vì có sẵn bối cảnh
  của dự án.
- Chạy sẵn cho mọi tin đến: tốn hạn mức cho những tin chủ không đọc.
- Nối người Telegram với người Zalo: dễ gộp nhầm và làm lộ ngữ cảnh giữa hai app.

## Hệ quả

- Nội dung công việc trong phân tích được lưu ở server, có giới hạn, và đi qua Anthropic bằng tài khoản Claude của máy
  ([danh mục dữ liệu](../privacy/data-inventory.md)).
- Không có máy online thì chỉ xem được bản đã lưu.
- Một nguồn lỗi không chặn phân tích; kết quả ghi rõ nguồn nào thiếu.
- Cột `machines.work_credentials` và cờ cùng tên trong heartbeat còn lại cho web cũ; không gì đòi chúng nữa.
- `PutChatAnalysis` cần location nginx riêng với body 128 KiB; cài qua deploy bằng root.
