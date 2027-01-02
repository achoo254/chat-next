# ADR 0053: AI ở terminal tra được Knowledge, và đếm lượt AI đọc

Trạng thái: **đã chấp nhận** (02/01/2027, quyết định của chủ sở hữu). Bổ sung [ADR 0043](./0043-kb-ai-knowledge-store.md) và
[ADR 0045](./0045-kb-ai-managed.md); không đổi quyền ghi nào.

## Bối cảnh

AI ghi vào Knowledge đều đặn, nhưng hầu như không ai đọc lại: phiên Claude Code mở ngoài tunelo không có công cụ tra, và không nơi nào ghi
lại việc đọc, nên không trả lời được câu «kho bài có đáng giữ không».

## Quyết định

- **`tunelo mcp --knowledge`** (tunelo 3.111.0): MCP qua stdio chỉ có `kb_search`, `kb_get_document`, `kb_recent`, `kb_list_documents`. Không
  có công cụ chat, tunnel, Localman hay Hành Trình, không có công cụ ghi, không dùng vé phiên kể cả khi thừa hưởng từ môi trường. Luật «khi nào
  nên tra» nằm trong `instructions` của MCP, không thêm tệp quy tắc trên máy. Người dùng tự đăng ký một lần trên mỗi máy:
  `claude mcp add --scope user tunelo-knowledge -- tunelo mcp --knowledge`. Phiên do tunelo mở tự bỏ MCP này vì đã có `tunelo`.
- **Đếm lượt đọc** (migration KB `0028`): `kb.ai_searches` đếm số lần tìm và số lần không thấy gì; `kb.ai_reads` đếm cho từng bài số lần hiện
  trong kết quả (`found`) và số lần được đọc trọn (`opened`). Gộp theo ngày UTC và bên gọi: `session` (phiên tunelo mở), `terminal`,
  `machine` (việc nền của tunelo, như bộ chưng cất tra trước khi ghi), `other` (tunelo cũ, không nói). Không lưu câu tìm hay chữ của bài.
- Bên gọi là lời tự khai trong `_meta` của lời gọi MCP (`tunelo/caller`), chỉ để xếp số, không cấp quyền gì.
- Đếm hỏng không bao giờ làm hỏng câu trả lời; Knowledge không nhận ghi thì không đếm. Số giữ một năm, mất theo bài và theo tài khoản, có trong
  bản xuất (`kb/ai_reads.json`, `kb/ai_searches.json`).

## Hệ quả

- Trí nhớ đồng bộ thành tệp trên máy (ADR 0040) được AI đọc thẳng từ tệp, nên **không** nằm trong các số này: số thấp ở chủ đề trí nhớ không có
  nghĩa là trí nhớ không được dùng.
- Xem số trên server, bài AI ghi được đọc nhiều nhất trong 30 ngày:

  ```sql
  SELECT d.title, sum(a.found) AS found, sum(a.opened) AS opened
  FROM kb.documents d LEFT JOIN kb.ai_reads a ON a.document_id = d.id AND a.caller <> 'machine' AND a.day > current_date - 30
  WHERE d.origin <> 'human' AND d.deleted_at IS NULL GROUP BY d.id, d.title ORDER BY opened DESC NULLS LAST, found DESC NULLS LAST;
  ```
