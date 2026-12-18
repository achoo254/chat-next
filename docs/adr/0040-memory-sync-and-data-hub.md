# ADR 0040: Trí nhớ AI đồng bộ mọi máy, Knowledge là kho dữ liệu chung

Trạng thái: **đã chấp nhận** (05/12/2026). Mở rộng [ADR 0035](./0035-knowledge-base-in-chat.md) (Knowledge Base trong Chat), dựa trên
[ADR 0028](./0028-ai-in-conversation.md) (AI chỉ chạy trên máy tunelo của người dùng). Plan: `plans/dattqh/261205-1700-kb-data-hub-ai-memory-sync/`
của workspace `hoandat-app`. Thay một phần bởi [ADR 0044](./0044-intel-bot-and-lean-knowledge.md) (07/12/2026): xem tin qua bot «Tình báo», Knowledge bỏ Nguồn dữ liệu và Bộ sưu tập. Phần «Tin tình báo nằm trong Knowledge» bị thay bởi [ADR 0051](./0051-remove-news-collection.md) (18/12/2026: đã gỡ).

## Bối cảnh

Mỗi công cụ AI trên máy của người dùng (Claude Code, Codex, Antigravity) tự ghi trí nhớ ở thư mục riêng của máy đó. Claude Code còn khoá trí nhớ dự án
bằng đường dẫn, nên cùng một repo trên Windows và trên Mac là hai trí nhớ khác nhau. Người dùng muốn mọi máy có cùng trí nhớ, và muốn AI tự dọn trí
nhớ (gộp trùng, viết lại, bỏ mục cũ) mà không phải duyệt từng thay đổi. Đồng thời Knowledge trở thành nơi quản lý mọi dữ liệu thu thập (tài liệu,
trí nhớ, nguồn số liệu, nguồn tình báo); các menu như Kinh doanh chỉ hiển thị.

## Quyết định

- **Bộ sưu tập Trí nhớ là bản gốc** (sau ADR 0044 là cây «Trí nhớ» trong «Trí nhớ AI», vẫn ở bảng `kb.collections`). File trí nhớ trên máy là bản dựng lại từ nó. Mỗi máy chạy tunelo thu mục mà công cụ AI tự ghi, gửi lên bằng
  `kb_remember`, rồi dựng lại file của từng công cụ từ toàn bộ trí nhớ.
- **Phạm vi chủ đề** bằng nhãn, bên cạnh `chat:N` đã có: `repo:<host/owner/name>` (đúng cho một repo, định danh lấy từ remote của bản clone, chữ
  thường, nên mọi máy gặp nhau) và `machine:<tên>` (đúng cho một máy). Không có nhãn nào là đúng ở mọi nơi. Chủ đề của một chat không có repo hay máy.
  Cùng tiêu đề nhưng khác phạm vi là hai chủ đề.
- **Phiên chat chỉ đọc chủ đề đúng ở mọi nơi** (như trước). Chủ đề của repo hay máy chỉ máy đồng bộ đọc, bằng `kb_memory_review` với `all_scopes`.
- **Thay đổi `set_scope`** trong lô kiểm tra trí nhớ đổi phạm vi một chủ đề (đổi nhãn, không tạo phiên bản). Hoàn tác của lô không trả lại phạm vi cũ.
  Hai chủ đề chỉ gộp được khi cùng phạm vi.
- **Nới luật D7 (ADR 0035) cho riêng việc dọn trí nhớ:** lô thay đổi do chính máy tunelo của người dùng gửi khi nó giữ lease dọn trí nhớ được áp ngay,
  không có thẻ duyệt trên thiết bị. Phiên chat vẫn phải được duyệt như cũ. Mọi lô vẫn đi qua `ApplyMemoryReview` (đúng phiên bản như đã đọc, bằng
  chứng cho việc bỏ dòng, chặn bí mật), mỗi chủ đề bị sửa có phiên bản mới nên khôi phục được từ lịch sử, và chủ đề bị gộp vào thùng rác 30 ngày.
  AI không xoá vĩnh viễn.
- **Lease dọn trí nhớ:** một máy một lúc (`kb.memory_sync_lease`, 30 phút, máy giữ thì gia hạn). Máy khác chỉ thu và dựng.
- **Trạng thái từng máy** (`kb.memory_sync_machines`): công cụ đang đồng bộ, lần thu, lần dựng, lần dọn, số mục, mã lỗi ngắn. Không bao giờ chứa nội dung
  trí nhớ. Ghi qua `kb_memory_sync_report`, công cụ này không nằm trong nhóm công cụ nào mà tunelo đưa cho AI của phiên.
- **Lọc trước khi rời máy:** máy không gửi mục giống hồ sơ sự cố (tin điều tra tấn công, IOC). Máy chủ vẫn chặn bí mật và số giấy tờ như mọi lần ghi trí nhớ.
- **Không ghi trí nhớ vào thư mục repo.** Với Codex và Antigravity, máy dựng trí nhớ vào thư mục dữ liệu của tunelo và chỉ thêm một khối có dấu mở, đóng
  vào file hướng dẫn chung của người dùng (`~/.codex/AGENTS.md`, `~/.gemini/GEMINI.md`), không đụng phần ngoài khối.
- **Tin tình báo nằm trong Knowledge** (quyết định của chủ 05/12/2026, thay quyết định trước đó giữ tin tình báo trong một module và bảng riêng của Chat):
  tin an ninh mà máy tunelo đọc từ nhóm ([ADR 0037](./0037-threat-intel-reader.md), [ADR 0039](./0039-threat-intel-ai-triage.md)) nằm ở bảng
  `kb.intel_items` (migration KB `0014`), theo luật của Knowledge: ghi qua cổng chuyển trạng thái của KB, đọc theo chủ, `op_id` cho mọi lệnh ghi, xoá cùng
  tài khoản và khôi phục KB, có trong `kb/intel.json` của bản xuất. Văn bản (của người lạ) niêm phong bằng `sealbox`, gắn chủ và mã tin của máy.
  Công cụ MCP là `kb_intel_add_items` (`kb:write`, chỉ bộ đọc tin của máy) và `kb_intel_list`, `kb_intel_get`, `kb_intel_triage_guide` (`kb:read`);
  web đọc qua `KbService` (`ListKbIntel`, `MarkKbIntelRead`, `MarkAllKbIntelRead`, `DeleteKbIntel`, `CountKbIntelHot`) ở trang `/kb/intel`. Không
  có cờ riêng: tin tình báo bật cùng Knowledge (`KB_ENABLED`). Máy chủ tự quyết bậc như ADR 0037; tin nóng báo một lần bằng Web Push chung, không kèm
  nội dung.

## Hệ quả

- Xoá tài khoản và khôi phục KB xoá luôn hai bảng mới. Bản sao lưu KB cũ không có chúng (migration `0013`); tương tự `kb.intel_items` (migration `0014`).
- Máy tunelo cũ không có đồng bộ trí nhớ; máy chủ cũ không hiểu `repo`, `machine` nên máy mới dừng đồng bộ khi gặp máy chủ cũ.
- Đổi phạm vi bằng tay trên trang Trí nhớ là đổi nhãn như mọi tài liệu.

## Thay đổi an toàn

Chỉ thêm migration mới. Đổi việc áp lô không cần duyệt cho phiên chat, hay đưa nội dung trí nhớ vào trạng thái máy, cần ADR mới.
