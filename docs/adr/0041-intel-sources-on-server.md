# ADR 0041: Nguồn tình báo lưu trên máy chủ, một máy kéo tin có AI

Trạng thái: **bị thay thế bởi [ADR 0051](./0051-remove-news-collection.md)** (18/12/2026: thu thập tin đã gỡ hẳn). Đã chấp nhận (05/12/2026, quyết định của chủ sở hữu lúc 21:49). Thay phần «danh sách nguồn nằm trên máy» của
[ADR 0037](./0037-threat-intel-reader.md); dựa trên [ADR 0040](./0040-memory-sync-and-data-hub.md) (Knowledge là kho dữ liệu chung). Thay một phần bởi [ADR 0044](./0044-intel-bot-and-lean-knowledge.md) (07/12/2026): xem tin qua bot «Tình báo», Knowledge bỏ Nguồn dữ liệu và Bộ sưu tập.

## Bối cảnh

Từ tunelo 3.74 mỗi máy giữ danh sách nhóm nguồn tình báo của riêng nó (`chat-intel.json`), kèm vị trí đã đọc tới; trang Nguồn dữ liệu phải chọn
máy rồi mới bật được từng nhóm qua khung `ChatIntel*` của kết nối thiết bị. Đổi máy thì mất danh sách và đọc lại từ đầu, hai máy có thể cùng đọc
một nhóm, và một máy không có khoá Cố vấn vẫn được bật nguồn dù không chấm điểm được tin nào. Knowledge đã là nơi giữ mọi dữ liệu thu thập (ADR 0040).

## Quyết định

- **Một danh sách cho tài khoản, trên máy chủ.** Bảng `kb.intel_sources` (migration KB `0015`): mã chat, tiêu đề, app, `seen_seq` (tin mới nhất
  đã đọc; trống khi chưa đọc lần nào, khi đó máy bắt đầu từ tin mới nhất), trạng thái `ok | hidden | no_ai | error` kèm mã lỗi ngắn, lần đọc cuối.
  Tối đa 50 nguồn. Không giữ nội dung tin nhắn.
- **Chủ chọn một máy kéo tin** (`kb.intel_reader`, mã máy trong `public.machines` của chính chủ). Chỉ máy đó đọc nhóm, chấm điểm bằng Jev và đẩy
  tin (`kb_intel_add_items` như cũ). Máy khác, hoặc máy kéo đã bị gỡ khỏi tài khoản, hỏi danh sách thì được trả lời không phải máy kéo và không
  đọc; báo vị trí thì bị từ chối `kb_intel_not_reader`. Đổi máy kéo giữ nguyên vị trí đã đọc, nên máy mới đọc tiếp, không đọc lại; trạng thái máy cũ để lại được xoá.
- **Máy kéo phải có AI.** Giao diện chỉ cho chọn máy đang kết nối có khoá Cố vấn (`MachineInfo.advisor.key_set`) và chạy tunelo 3.83 trở lên; máy
  khác hiện xám kèm lý do. Máy được chọn mà mất khoá thì không đọc và báo mọi nguồn `no_ai`; trang hiện rõ.
- **Vị trí không bao giờ lùi:** máy chủ chỉ nhận vị trí lớn hơn (`greatest`), báo không kèm vị trí thì giữ nguyên; vị trí chỉ trống lại khi chủ tắt
  rồi bật lại nguồn.
- **Ẩn với AI:** máy chủ không cho bật một chat chủ đang ẩn với AI (hoặc không còn là thành viên) và cho biết nguồn nào đang bị ẩn; máy bỏ qua nguồn
  đó (trạng thái `hidden`, giữ vị trí), khi hiện lại thì nhảy tới tin mới nhất, không đọc tin viết lúc ẩn, và Chat vẫn từ chối đọc chat ẩn như trước.
- **Web:** `KbService.ListKbIntelSources`, `SetKbIntelSource`, `SetKbIntelReader`. **Máy:** ba công cụ MCP nội bộ nhóm `kb`
  (`kb_intel_sources_read` `kb:read`, `kb_intel_sources_report` và `kb_intel_sources_import` `kb:write`, đều có `op_id`), không nằm trong nhóm công
  cụ nào tunelo đưa cho AI của phiên.
- **Nhịp gọi:** mỗi phút máy hỏi danh sách một lần; máy kéo báo vị trí và trạng thái của từng nguồn ngay khi đọc xong nguồn đó (một lời gọi cho mỗi
  nguồn có thay đổi, không theo từng tin; lượt không có thay đổi gửi một báo rỗng để máy chủ biết máy còn chạy). Báo không gửi được thì nằm trong
  file riêng tư `chat-intel-pending.json` và được gửi đầu lượt sau, kể cả sau khi khởi động lại; lượt hỏng giữa chừng không mất tiến độ. Nhịp hỏi
  Jev (6 lần một phút), lọc bí mật và rò rỉ giữ nguyên.
- **Khoá tin theo nội dung:** mã của một tin là băm của bộ CVE (khi có) hoặc của các từ trong văn bản, đúng cách máy gộp tin trùng; hai máy đẩy
  cùng một tin thì máy chủ cập nhật một dòng. Tin đã có với khoá ngẫu nhiên cũ giữ nguyên.
- **Chuyển đổi một lần:** máy có `chat-intel.json` cũ đẩy danh sách kèm vị trí lên khi danh sách của tài khoản chưa từng được quản lý trên máy chủ;
  máy chủ bỏ qua chat ẩn hoặc đã rời. Nếu chưa chọn máy kéo và máy đang có khoá Cố vấn thì máy đó thành máy kéo (nó vẫn đang đọc các nguồn này). Xong
  thì file được đổi tên `chat-intel.json.migrated`, không xoá. Máy chủ ghi dấu «đã quản lý trên máy chủ» (`kb.intel_sources_settled`, migration KB
  `0016`) khi chủ bật/tắt nguồn, chọn máy kéo, hoặc khi một máy đã chuyển đổi; có dấu rồi thì danh sách cũ chỉ được cất đi, kể cả khi chủ đã tắt
  hết nguồn, và không tự chọn máy kéo.
- **Khung `ChatIntelList/Set/Remove/State` bị bỏ:** tunelo mới trả `ERROR_REASON_UNSUPPORTED_REQUEST`, giữ định nghĩa trong proto để không dùng lại số
  trường. Không trả lời song song cho web cũ: web triển khai cùng máy chủ nên không còn bản nào gửi các khung này.

## Hệ quả

- Đổi máy, cài lại hay tắt máy kéo không mất danh sách; chọn máy khác là đọc tiếp. Khi không chọn máy nào thì không nhóm nào được đọc.
- Máy chạy tunelo cũ hơn 3.83 vẫn đọc danh sách riêng của nó (và có thể đẩy tin trùng với máy kéo) cho tới khi cập nhật; giao diện không cho chọn máy
  đó làm máy kéo. Chấp nhận, không sửa.
- Ba công cụ nội bộ hiện với mọi client MCP có `kb:write` / `kb:read` của chủ, như `kb_intel_add_items`: tunelo không đưa chúng cho AI của phiên,
  nhưng một client MCP khác của chính chủ có scope đó vẫn thấy. Chấp nhận, không sửa.
- Mã máy do máy tự khai trong lời gọi MCP (token MCP theo tài khoản, không theo máy). Mọi máy đều là máy của chính chủ, nên khai sai chỉ làm máy đó
  đọc thay máy được chọn; không lộ dữ liệu của người khác.
- Xoá tài khoản và khôi phục KB xoá ba bảng (`kb.DeleteAccount`, `restore.go` có `to_regclass` cho bản sao lưu cũ).
