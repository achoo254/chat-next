# ADR 0035: Knowledge Base nằm trong Chat

Trạng thái: **đã chấp nhận** (01/12/2026). Plan: `plans/dattqh/261130-1433-kb-into-chat/` của workspace `hoandat-app`, kết quả thử ở
`research/` của plan đó. Thay một phần bởi [ADR 0044](./0044-intel-bot-and-lean-knowledge.md) (07/12/2026): người dùng không còn tạo bộ sưu
tập; tên các bộ cũ thành thẻ, chỉ còn cây «Trí nhớ» và «AI ghi» của hệ thống. Thay một phần bởi [ADR 0045](./0045-kb-ai-managed.md)
(07/12/2026): AI ghi Knowledge không cần duyệt. Có một ngoại lệ cho [ADR 0001](./0001-id-scheme.md) (UUID) và một quy tắc mới cho việc xoá tệp đã lưu.

## Bối cảnh

Knowledge Base (KB) đang là một app riêng (`kb-next`, máy chủ Node, DB `kb`, Meilisearch). Chủ sở hữu chủ yếu làm việc trong Chat và dùng AI ở đó,
nên KB chuyển hẳn vào Chat: giao diện, dữ liệu và xử lý. `kb.hoandat.com` chỉ còn phục vụ nội dung được chia sẻ. Đây là các quyết định mà sửa về sau
phải chuyển dữ liệu hoặc làm hỏng client.

## Quyết định

- **Module `internal/kb` trong máy chủ Chat**, schema `kb` trong DB `chat`. Migration của KB dùng **bảng phiên bản riêng** `kb.goose_db_version`:
  dùng chung với Chat thì sau khi dựng lại schema, goose không tạo lại bảng và không báo lỗi. Không có khoá ngoại từ `public` sang `kb`. Ngoài
  module `kb`, không chỗ nào được truy vấn bảng KB (có test canh).
- **UUID là ngoại lệ của ADR 0001.** Tài liệu, phiên bản, tệp và link chia sẻ giữ UUID cũ, để `/d/<uuid>`, link `[[ ]]` và trích dẫn cũ vẫn
  dùng được. ID của Chat không lộ trong địa chỉ KB.
- **Một lớp kiểm quyền** cho RPC, MCP, tìm kiếm, tệp và trang chia sẻ. Chỉ chủ tài liệu và AI của họ đọc được bài chưa chia sẻ; **người vận hành
  không có ngoại lệ**. Nhóm `personal | library` là trường riêng, độc lập với công khai và bộ sưu tập; chỉ chủ tài liệu đổi được.
- **«Ẩn với AI»** áp dụng khi bài, bộ sưu tập (kể cả cấp trên; từ ADR 0044 chỉ còn bộ của hệ thống) hoặc chat nguồn bị ẩn. Thiếu dữ liệu thì coi là ẩn. Kiểm lại ngay trước mỗi lần gửi
  cho AI hoặc Jev. Bình luận, ghi chú, sheet và slide ẩn, và chữ đã xoá trong tệp Office không bao giờ vào chữ đã trích.
- **Kho tệp:** `media.Objects` với tiền tố `kb/`, ghi dòng `pending` trước khi tạo object rồi mới chuyển `ready`. Bản lưu từ tin nhắn là bản riêng,
  vẫn còn khi tin bị xoá; sao chép giữ khoá `FOR SHARE`. **Mọi việc xoá object đã lưu, của Chat hay KB, phải đi qua `media.WhileRemovalAllowed`**
  để không xoá trong lúc sao lưu.
- **Trạng thái chuyển** `legacy → frozen → chat-read → chat`, tách nơi đọc và nơi ghi, có `epoch` tăng dần và cờ `hold` riêng. Trạng thái nằm trong
  tệp ngoài DB (ghi tạm, `fsync`, đổi tên); DB giữ bản sao `public.kb_anchor`, hai nơi khác nhau thì từ chối ghi. Mỗi lần ghi kiểm trạng thái trong
  transaction dưới khoá chia sẻ, mỗi lần đổi trạng thái lấy khoá độc quyền. Đã sang `chat` thì không quay lại, kể cả sau khi khôi phục DB.
- **Nhật ký riêng tư** nằm ngoài DB, mã hoá bằng khoá công khai, có số thứ tự và chuỗi hash. Nó ghi mọi thao tác làm giảm quyền hoặc xoá dữ liệu
  (thu hồi link, gỡ chia sẻ, chuyển riêng tư, ẩn với AI, thùng rác, xoá vĩnh viễn, xoá tài khoản) và được ghi bền **trước khi** báo thành công. Nhật ký chỉ
  nằm trên server (01/12: chủ sở hữu bỏ bản sao về Mac). Khôi phục xong thì giữ chia sẻ và AI đóng cho tới khi áp dụng xong nhật ký; thiếu đoạn
  hoặc mất khoá thì không mở.
- **Khôi phục riêng KB** chỉ đụng schema `kb` và tệp `kb/`, không đụng tin nhắn.
- **Tìm kiếm bằng PostgreSQL**, không Meilisearch: vector theo tài liệu và theo đoạn do Go tạo bằng `vifold`. Gợi ý khi gõ sai chỉ lấy từ bài công khai.
  Tìm theo nghĩa chạy trên máy tunelo bằng khoá của người dùng; long-poll của máy chỉ báo có việc, không gửi nội dung. Làm ngày 04/12/2026
  (package `kbmeaning`, `machineapi/kb_search.go`, `apps/agent/src/kb/meaning-search.ts`): máy nhận việc bằng secret của máy cộng token
  `tunelo-agent` có `kb:read` của đúng chủ; máy chủ gửi câu hỏi và tối đa 100 bài AI được đọc (tiêu đề, 280 ký tự đầu), Jev chọn tối đa 3 bài,
  máy chủ gửi tối đa 24 đoạn của chúng, Jev chấm, máy trả mã đoạn và điểm; máy chủ đọc lại theo quyền rồi mới cho web. Mỗi bước đọc qua
  `CandidatesForAI`, `PassagesForAI`, `MeaningHitsForAI` ngay trước khi gửi. Cả lượt tối đa 4 giây; web gọi `SearchKb` cùng lúc và không chờ.
  Máy chỉ nhận việc khi có khoá Cố vấn và nhóm công cụ `kb` đang bật (`mcpGroups`), nên tắt nhóm `kb` là tắt tìm theo nghĩa trên máy đó.
  Ẩn một bài giữa lúc máy đã lấy dữ liệu và lúc gửi Jev không thu hồi được phần đã lấy (giới hạn đã nêu ở S5, trang quyền riêng tư nói rõ).
- **Trang chia sẻ** chạy trên host riêng, không cookie, RPC, `/mcp` hay `/ws` của Chat, và không có script. Trình xem Office cho người ngoài nằm ở
  tên miền đăng ký khác (`hoandat.io.vn`), trong khung `sandbox` không `allow-same-origin`. PDF có script hoặc không kiểm được chỉ hiện chữ và nút tải.
- **Quyền AI:** chỉ `tunelo-agent` xin được `kb:read`, `kb:write` cho resource Chat MCP; không công bố hai quyền này trong metadata. Mọi lần AI ghi KB
  phải được duyệt trên thiết bị (trừ `remember` hoàn tác được, và từ [ADR 0043](./0043-kb-ai-knowledge-store.md) trừ bài máy tunelo tự thu vào «AI ghi»); AI không xoá vĩnh viễn, không chia sẻ, không sửa nội dung đang chia sẻ.

## Hệ quả

- `KB_ENABLED=false` ẩn toàn bộ tính năng; khi bật, mọi lệnh vẫn theo trạng thái chuyển.
- Xoá tài khoản và xuất dữ liệu của Chat bao gồm KB. Bộ sao lưu nào chép file sau này phải gồm cả tệp `kb/`.
- Đổi quy tắc tách từ hoặc fold phải tăng phiên bản và lập lại chỉ mục (như ADR 0005).
- Dữ liệu cá nhân trong schema cất tạm (`kb_void_*`) phải được xoá theo tài khoản và có hạn.

## Thay đổi an toàn

Chỉ thêm migration mới; bản Chat trước vẫn chạy được với schema mới. Đổi trạng thái chuyển, quyền đọc hoặc nhật ký riêng tư cần ADR mới.
