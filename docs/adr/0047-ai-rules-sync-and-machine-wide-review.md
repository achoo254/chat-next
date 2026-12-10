# ADR 0047: Quy tắc AI đồng bộ mọi máy, mục toàn máy qua AI duyệt và Jev quyết định

Trạng thái: **đã chấp nhận** (10/12/2026). Mở rộng [ADR 0040](./0040-memory-sync-and-data-hub.md) (trí nhớ AI đồng bộ mọi máy).

## Bối cảnh

Trí nhớ AI đã đồng bộ giữa các máy (ADR 0040), nhưng quy tắc người dùng viết cho AI (`~/.claude/rules/*.md` của Claude Code) thì
không: mỗi máy giữ bản riêng, chép tay giữa Mac và PC, và một lần cài lại AgentKit có thể ghi đè quy tắc đã sửa tay. Người dùng muốn
quy tắc giống nhau trên mọi máy và mọi repo. Người dùng cũng chốt (10/12/2026): mọi thứ áp cho toàn máy phải qua bước kiểm duyệt của
AI rồi gửi đề xuất cho Jev quyết định, để không ghi thừa hay ghi đè ghi nhớ của từng repo; quy tắc trong repo vẫn là quy tắc cao nhất.

## Quyết định

- **Quy tắc AI là bảng riêng** `kb.ai_rules` (migration KB `0024`): mỗi tên tệp một dòng, `version` tăng mỗi lần đổi, quy tắc bị xoá
  giữ dòng (`deleted`, giữ chữ cuối) để mọi máy biết mà xoá. Không nằm trong Trí nhớ: AI dọn trí nhớ không gộp hay viết lại quy tắc.
  Tối đa 200 quy tắc, mỗi quy tắc 64 KiB, chữ giống bí mật bị từ chối như trí nhớ.
- **Hai công cụ chỉ máy tunelo dùng** (token client `tunelo-agent`, không nằm trong nhóm công cụ của phiên AI nào): `kb_rules_read` đọc
  hết, `kb_rules_put` thêm, sửa hay xoá một quy tắc kèm `base_version` là bản máy đã đọc; quy tắc đã đổi từ máy khác thì từ chối
  `kb_rule_changed`. Mỗi lần ghi cần `op_id`.
- **Máy tunelo đồng bộ** trong lượt đồng bộ trí nhớ, giữa bước thu và bước dựng: tệp `*.md` chữ thường ở `~/.claude/rules/`. Tệp đúng
  y như bản cài AgentKit ghi (hash có trong `~/.agentkit/adapters/*/*/.agentkit/native-skill-hashes.json`) là của bộ cài, không gửi;
  khi bộ cài ghi đè quy tắc người dùng đã sửa, máy viết lại bản của người dùng. Cả hai máy cùng sửa một quy tắc đã đồng bộ: bản sửa
  sau thắng, bản cục bộ bị thay được cất ở `<dữ liệu tunelo>/memory-sync/rules-replaced/`. Bản máy chưa từng đồng bộ, hay bản
  kiểm duyệt giữ lại ở máy, không bao giờ bị bản của máy khác ghi đè (giờ trên Chat là lúc máy kia gửi, không phải lúc bản đó được
  viết): bản của máy đi qua kiểm duyệt. Xoá tệp ở một máy thì xoá ở mọi máy. Codex và
  Antigravity đọc quy tắc qua thư mục dựng của tunelo, được liệt kê trong khối của tunelo ở `AGENTS.md`, `GEMINI.md`.
- **Mục toàn máy qua kiểm duyệt trước khi rời máy**: một quy tắc thêm hay sửa, và một dòng trí nhớ chung (phạm vi mọi repo, mọi máy).
  Claude của máy đọc mục đó cạnh các quy tắc chung, trí nhớ chung và tên các chủ đề trí nhớ của từng repo, rồi đề xuất: đồng bộ, không
  vì trùng, hay không vì đè lên quy tắc hoặc ghi nhớ riêng của repo, kèm tóm tắt trừu tượng. Jev quyết định từ tóm tắt đó (không bao giờ
  thấy chữ gốc, đường dẫn hay tên repo). Chỉ khi Jev chắc chắn (`confident`, luật ở `advisor-verdict.ts`) chọn đồng bộ thì mục mới
  gửi lên. Jev chắc chắn chọn không, hoặc không chắc: quy tắc ở lại máy và không hỏi lại tới khi tệp đổi; dòng trí nhớ không gửi, tệp
  vẫn vào thư mục `harvested/`. Không có Claude hay khoá Advisor: mục chờ lượt sau. Xoá quy tắc và trí nhớ của một repo không qua
  bước này.
- **Repo luôn ưu tiên**: tunelo viết tệp `~/.claude/rules/tunelo-rules-sync.md` (không đồng bộ) nói quy tắc và ghi nhớ của repo đang
  làm thắng mục toàn máy khi khác nhau; khối của Codex và Antigravity có cùng câu, `kb-global.md` nhắc lại trong mô tả.
- Xoá tài khoản và khôi phục KB xoá luôn `kb.ai_rules`; bản xuất có `kb/ai_rules.json`.

## Hệ quả

- Máy không có khoá Advisor hay không có Claude đăng nhập sẽ không gửi được quy tắc mới và dòng trí nhớ chung mới; phần trí nhớ của
  repo vẫn đồng bộ như cũ.
- Máy chủ cũ không có hai công cụ: phần quy tắc dừng, trí nhớ vẫn chạy.
- Chưa có màn xem quy tắc trên web; quy tắc đọc ở thư mục của từng máy hoặc trong bản xuất.

## Cách thay đổi

Cho quy tắc hay dòng trí nhớ chung đi mà không qua Jev, hoặc để phiên AI thấy hai công cụ quy tắc, cần ADR mới. Bảng chỉ thêm
migration mới.
