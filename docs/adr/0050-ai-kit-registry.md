# ADR 0050: Bộ AI trong Knowledge, kho skill, plugin và agent có phiên bản cho Claude Code

Trạng thái: **đã chấp nhận** (15/12/2026). Mở rộng [ADR 0040](./0040-memory-sync-and-data-hub.md) (trí nhớ AI đồng bộ mọi máy) và
[ADR 0047](./0047-ai-rules-sync-and-machine-wide-review.md) (quy tắc AI đồng bộ, mục toàn máy qua Jev).

## Bối cảnh

Knowledge đã giữ trí nhớ và quy tắc AI của chủ sở hữu, và tunelo đồng bộ chúng xuống mọi máy. Skill, agent và plugin thì chưa có ai
quản: skill riêng nằm ở `~/.claude/skills` của từng máy, skill vận hành của từng repo nằm ở `.claude/skills` (repo bỏ qua `.claude/`,
bản dùng chung chép tay trong một repo private), không có phiên bản, không biết máy nào đang chạy bản nào, và một lần AI sửa hỏng một
skill thì không có đường quay lại. Chủ sở hữu chốt thiết kế ngày 15/12/2026, qua một buổi hỏi đáp: Knowledge thành nguồn sự thật duy
nhất, có phiên bản, cho cả những thứ đó.

## Quyết định

- **Chỉ phục vụ chủ sở hữu**, nhưng mỗi mục mang `user_id` và phạm vi, để sau mở cho người khác mà không phải chuyển dữ liệu.
- **Quản lý skill và agent do chủ sở hữu viết**, đóng thành plugin theo định dạng plugin của Claude Code. Không chép, không sửa hàng bên
  thứ ba (AgentKit, marketplace của người khác): máy chỉ báo về danh sách tên, nguồn, phiên bản. Không quản `CLAUDE.md`, `AGENTS.md`
  (đã nằm trong git của repo), hook và `settings.json` (đường dẫn riêng từng máy); muốn phân phối hook thì đóng vào plugin.
- **Đơn vị là plugin, gom theo mảng**: vài plugin chung (phạm vi mọi repo) và một plugin vận hành cho mỗi repo (phạm vi một repo). Mỗi
  plugin có các phiên bản; mỗi phiên bản là trọn bộ tệp của plugin, không sửa được sau khi tạo.
- **Đường sửa**: phiên AI sửa plugin trong một bản làm việc trên máy và chạy thử, rồi gửi trọn bộ tệp làm **đề xuất** qua công cụ MCP.
  Máy chủ từ chối ngay chữ giống bí mật (như trí nhớ). Sau đó một máy tunelo kiểm đề xuất: `claude plugin validate`, quét bí mật, IP,
  tên máy và nội dung sự cố, kiểm cú pháp script, chạy bộ eval nếu plugin có; trượt một bước là đề xuất bị từ chối, kèm lý do. Qua
  hết thì Claude của máy tóm tắt trừu tượng thay đổi và Jev quyết định như ADR 0047: chỉ khi Jev chắc chắn chọn phát hành thì phiên
  bản mới được duyệt; không chắc thì đề xuất chờ chủ sở hữu duyệt tay trên web.
- **Số phiên bản**: bản được duyệt tự tăng patch; đề xuất có thể xin minor hay major khi đổi hành vi. Rollback là phát hành lại nội
  dung một bản cũ thành số phiên bản mới; không xoá lịch sử. Bản cũ đã qua duyệt nên rollback không qua Jev lần nữa.
- **Phân phối qua marketplace plugin của Claude Code**: bản đã duyệt được đẩy vào một repo GitHub private của chủ sở hữu làm marketplace,
  và Claude Code mỗi máy cài, cập nhật từ đó. Máy chủ Chat **không giữ khoá GitHub**: việc đẩy do một máy tunelo của chủ sở hữu làm
  (giữ lease, như lượt gộp trí nhớ), bằng đăng nhập GitHub sẵn có của máy. Repo marketplace chỉ là bản phát hành; sửa trực tiếp ở đó sẽ
  bị lần đẩy sau ghi đè.
- **Máy tunelo cài đặt**: thêm marketplace, cài plugin chung ở phạm vi người dùng, bật plugin của repo nào chỉ ở repo đó bằng khoá
  `enabledPlugins` trong `.claude/settings.local.json` của repo (chỉ đụng khoá này, giữ nguyên phần còn lại). Phụ thuộc Python của
  script cài vào venv dùng chung của skill theo `requirements.txt` của plugin. Skill cũ trùng tên chỉ được chuyển vào thư mục sao lưu
  của tunelo sau khi plugin thay nó đã cài và nạp được; không xoá.
- **Không có bí mật trong plugin**: script đọc bí mật lúc chạy, từ nơi giữ env của chủ sở hữu hay vault. Repo marketplace private nhưng
  vẫn coi như có thể lộ.
- **Web**: mục «Bộ AI» trong Knowledge: danh sách plugin kèm phiên bản, lịch sử có diff, hàng đề xuất với kết quả kiểm và quyết định
  của Jev (duyệt, từ chối tay), nút rollback, bảng mỗi máy đang chạy bản nào và cài hàng bên thứ ba gì. Không sửa code plugin trên web.
- Trí nhớ và quy tắc giữ nguyên đường đồng bộ của ADR 0040 và 0047.
- Xoá tài khoản và khôi phục KB xoá luôn các bảng của Bộ AI; bản xuất có thư mục `kb/ai_kit/`.

## Cài đặt phía máy chủ

- Bảng `kb.ai_kit_plugins`, `kb.ai_kit_versions` (bộ tệp tar.gz do máy chủ đóng, cùng tệp thì cùng byte), `kb.ai_kit_machines`,
  `kb.ai_kit_publish_lease` (migration KB `0025`). Giới hạn: 50 plugin, 300 tệp và 2 MiB nén mỗi bản, 20 đề xuất chờ cùng lúc; một
  lần gọi MCP tối đa 1 MiB.
- Bản duyệt đầu tiên của một plugin luôn là `1.0.0`; sau đó tăng theo `bump` của đề xuất. Khi duyệt, máy chủ ghi số vào `version` của
  `.claude-plugin/plugin.json` và lấy `description` ở đó làm mô tả plugin.
- Công cụ phiên AI: `kb_kit_list`, `kb_kit_get`, `kb_kit_propose`, `kb_kit_rollback` (ghi kèm `op_id`). Công cụ chỉ máy tunelo (client
  `tunelo-agent`): `kb_kit_review_queue`, `kb_kit_review_put` (`approve`, `reject`, `wait`), `kb_kit_publish_claim`,
  `kb_kit_publish_done`, `kb_kit_machine_report`. Chủ sở hữu chỉ duyệt tay được đề xuất đã qua bộ kiểm của máy (`wait`).
- Mã lỗi: `kb_kit_changed` (bản gốc không còn là bản mới nhất), `kb_kit_not_pending`, `kb_kit_not_publisher`.

## Cài đặt phía máy tunelo

- Kiểm đề xuất và phát hành chạy cuối lượt 10 phút của đồng bộ trí nhớ (`apps/agent/src/ai-kit/`), cần nhóm `kb` và đăng nhập Chat.
  `claude plugin eval` không chạy trong bộ kiểm tự động vì nó chạy code của đề xuất trên máy; báo cáo ghi bỏ qua.
- Máy phát hành là máy có `aiKit.marketplace` (`owner/name`) trong `config.json` của tunelo; tên repo không ghi trong repo này.
  `aiKit.publish: false` để máy chỉ cài, không phát hành (không đặt: vẫn phát hành như nghĩa ban đầu của khoá).
- Máy có `aiKit.marketplace` cài plugin của chủ mỗi lượt (`ai-kit-install.ts`): marketplace thêm hoặc cập nhật bằng
  `claude plugin marketplace`, tên lấy từ `marketplace list --json`; plugin `global` cài và bật ở phạm vi người dùng; plugin `repo` cài,
  tắt ở phạm vi người dùng và bật bằng `enabledPlugins` trong `.claude/settings.local.json` của thư mục dự án cùng repo (kể cả thư mục gốc của bản clone khi Claude Code mở ở thư mục con: skill cũ ở đó cũng được chuyển đi), và của thư mục
  workspace chứa bản clone của repo ngay bên trong, nơi Claude Code thường mở (chỉ khi git bỏ qua tệp đó; JSON hỏng thì không ghi). Plugin xoá trên máy chủ: gỡ và bỏ khoá. `requirements.txt` đổi: pip của venv skill dùng
  chung. Không đụng plugin hay marketplace khác.
- Thay skill cũ chỉ khi chủ bật `aiKit.replaceSkills: true` cho máy: thư mục skill trùng tên chuyển vào
  `<dữ liệu tunelo>/ai-kit/replaced/<ngày>/` sau khi plugin đã bật, không xoá, bỏ qua thư mục AgentKit, `synced`, `.venv`, liên kết và
  thư mục repo đang theo dõi.
- Mọi máy gửi `kb_kit_machine_report` khi danh sách đổi, không đổi thì mỗi giờ: tên, phiên bản và mã lỗi (kiểm, phát hành, cài),
  không đường dẫn hay tên máy, người dùng; dưới 64 KiB (cắt danh sách).
- `kb_kit_propose` không cần thẻ duyệt (giống `kb_remember`, trừ phiên đã có tin nhắn của người khác); `kb_kit_rollback` luôn hỏi.
- `kb_kit_propose` và `kb_kit_get` nhận `dir` (thư mục trên máy, trong thư mục làm việc của phiên, thư mục trusted/pinned,
  `~/.claude/skills` hoặc `<dữ liệu tunelo>/ai-kit/`; ngoài đó từ chối): tunelo tự đọc thư mục thành `files` hoặc ghi bản vào thư
  mục mới/rỗng, máy chủ không đổi; `kb_kit_get` có `dir` ở phiên có tin nhắn của người khác thì hỏi trên thiết bị.

## Cài đặt phía web

- Knowledge › «Bộ AI» (`/kb/ai-kit`, `apps/web/src/kb/kb-ai-kit.tsx`) qua `ListKbAIKit`, `GetKbAIKitHistory`, `DecideKbAIKit`, `GetKbAIKitFiles`, `RollbackKbAIKit`, `ListKbAIKitMachines` của `KbService`: danh sách plugin (phạm vi, bản mới nhất, số đề xuất chờ, lịch sử gập lại), hàng đề xuất với từng bước kiểm của máy và câu trả lời của Jev; chủ duyệt hay từ chối (bắt buộc lý do) đề xuất máy đã kiểm, đề xuất chưa kiểm chỉ hiện «Đang chờ máy kiểm». Mỗi bản trong lịch sử mở được tệp của nó (hộp cỡ L: danh sách tệp bên trái, nội dung bên phải; tệp nhị phân chỉ hiện cỡ), so với bản nó được làm từ (tệp thêm, sửa, bỏ và các dòng đổi, dòng không đổi gập lại), và quay lại bản đó (hộp xác nhận; rollback từ web ghi người đề xuất là `web`); đề xuất đang chờ mở được thay đổi so với bản gốc. Bảng máy: mỗi plugin một hàng, mỗi máy một cột, bản đã cài (lệch bản, tắt, chưa cài được tô), dưới bảng là bản tunelo, lỗi gần nhất và plugin bên thứ ba của từng máy.

## Hệ quả

- Máy chưa đăng nhập GitHub không cài được plugin; trí nhớ và quy tắc vẫn chạy.
- Không có máy tunelo nào bật thì đề xuất nằm chờ, không có gì được phát hành.
- Claude Code tự cập nhật marketplace private ở nền chỉ khi có token GitHub trong môi trường; thiếu thì máy cập nhật khi tunelo chạy
  lượt cài đặt.
- Skill trên máy đổi đường dẫn: script gọi tệp của mình qua `${CLAUDE_PLUGIN_ROOT}`, tên gọi thành `plugin:skill`.

## Cách thay đổi

Cho máy chủ giữ khoá GitHub, cho phiên bản qua mà không qua bộ kiểm và Jev (trừ rollback), hay quản cả hàng bên thứ ba, cần ADR mới.
Bảng chỉ thêm migration mới.
