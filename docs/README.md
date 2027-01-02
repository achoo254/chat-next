# Tài liệu

Thư mục này giữ phần "vì sao" và "ở đâu" của dự án. Cách làm cụ thể nằm trong code, test, `proto/` và `spec/`; khi tài liệu và nguồn đó lệch nhau, nguồn đó đúng và tài liệu phải sửa.

## Quyết định kiến trúc (ADR)

Mỗi ADR trong [`adr/`](./adr/) ghi một quyết định mà sửa về sau phải migrate dữ liệu hoặc phá vỡ client, cùng lý do, hệ quả và cách thay đổi an toàn.

| ADR | Tóm tắt |
|---|---|
| [0001 Sơ đồ định danh](./adr/0001-id-scheme.md) | Mọi id lộ ra ngoài nhỏ hơn 2^53; tin nhắn lộ ra bằng `(chat_id, seq)`, Snowflake chỉ dùng nội bộ. |
| [0002 Đồng bộ update](./adr/0002-sync.md) | `pts` theo người dùng, `chat_pts` cho chat `large`, `GetDifference`/`GetChatDifference`, `too_long`, `server_epoch` và các quy tắc đồng bộ phía client. |
| [0003 Outbox](./adr/0003-outbox.md) | Log outbox ghi trong cùng transaction, partition theo ngày, enum `kind` đầy đủ, cursor theo consumer, giao ngay sau commit cộng sweeper. |
| [0004 Định dạng văn bản](./adr/0004-text-format.md) | `text + entities[]` với offset UTF-16, allowlist scheme URL, giới hạn độ dài theo code point. |
| [0005 Fold tiếng Việt](./adr/0005-vietnamese-fold.md) | Một hàm bỏ dấu có đặc tả và test vector dùng chung cho TypeScript và Go. |
| [0006 Đăng nhập và phiên chat](./adr/0006-sign-in-and-chat-sessions.md) | Đăng nhập chỉ qua `auth-next`; phiên chat riêng của app nhưng chết theo grant của IdP. |
| [0007 Topology client](./adr/0007-client-topology.md) | Web chạy sync và SQLite trong worker; native chạy sync trên main thread và đẩy việc nặng xuống native theo lô. |
| [0008 Branding và đặt tên](./adr/0008-branding-and-naming.md) | `brand.config.json` là nguồn duy nhất cho tên, màu, scheme, domain. |
| [0009 Lưu trữ local](./adr/0009-local-storage.md) | SQLCipher trên native, cache không mã hoá trên web, dữ liệu local tách theo `(tenant, user)`. |
| [0010 Tenant theo domain](./adr/0010-tenants-by-domain.md) | Bị thay thế 24/10/2026 bởi [ADR 0013 Đơn tenant](https://github.com/achoo254/auth-next/blob/main/docs/decisions/0013-single-tenant.md) của `auth-next`: chỉ còn `hoandat.com`; giữ cột `tenant_id` = `primary`, Mini App và media trên domain đăng ký riêng. |
| [0011 Phiên native, bearer và CORS](./adr/0011-native-sessions-bearer-cors.md) | App iOS/Android đổi code qua `ExchangeNativeCode`, xác thực bằng bearer (hello ở `/ws`), CORS và origin WebView chỉ cho bearer, không bao giờ cho cookie. |
| [0012 Endpoint MCP](./adr/0012-mcp-endpoint.md) | `/mcp` cho công cụ AI, xác thực bằng access token của IdP (`aud` = `/mcp`), tool gọi lại handler của `/rpc`; `bots:admin` (webhook, token, xoá bot) cần scope riêng có cảnh báo và mã xác nhận hai bước thay cho đăng nhập lại 10 phút. |
| [0013 AI Agent (máy riêng)](./adr/0013-remote-machines.md) | Chat với claude trên máy riêng từ thiết bị khác: tiến trình nền trên máy, relay Tunelo, mã hoá đầu-cuối Noise KK, tài khoản là gốc tin cậy cả hai chiều (khoá thiết bị gắn phiên, thu hồi dứt điểm, chứng minh sở hữu khoá, tối đa 24 giờ khi Chat sập); MCP `tunelo` trong phiên claude và quyền ghi qua lần cấp duyệt. |
| [0014 Tunelo, tiến trình máy](./adr/0014-tunelo-machine-agent.md) | `tunelo` gộp CLI Tunelo, một lần đăng nhập cho tunnel/Chat/Localman, máy theo tài khoản (`tunelo login` đăng ký có chứng minh khoá, không mã cài), cây lệnh gọn có lệnh ẩn, `logout`/`uninstall`, profile Claude và đăng nhập từ xa, Localman gọi `localhost` của máy qua `/.tunelo/forward`. |
| [0015 Thông báo bảo mật từ IdP](./adr/0015-account-notices-from-idp.md) | `POST /api/account-notices`: IdP gửi thông báo bảo mật bằng token tự ký (`client_id` `auth-account-notices`, scope `account-notices`), Chat chuyển qua bot trợ lý; `204` cả khi không có người dùng để IdP không dò được tài khoản. |
| [0016 Xoá tài khoản chỉ ở IdP](./adr/0016-account-deletion-at-idp.md) | Chat không còn luồng xoá, giữ 30 ngày hay tự xoá; IdP gửi SET `account.deleted` tới `POST /api/idp/account-deleted` (kiểm JWKS, `typ: secevent+jwt`, `aud` = URL endpoint), Chat xoá ngay, nhóm và kênh chuyển cho người vai trò cao nhất rồi vào sớm nhất, bot bị xoá; `202` cả khi `sub` không có. |
| [0017 AI Agent không gắn với một AI](./adr/0017-provider-neutral-ai-agent.md) | Không AI mặc định, capability thay rẽ nhánh theo id, tài khoản theo từng AI, Antigravity qua `agy acp`. |
| [0018 Văn phòng của phiên AI](./adr/0018-office-view-babylon-normalized-agent-stream.md) | Bị thay thế 23/11/2026 bởi ADR 0027. Toà nhà 3D Babylon.js (bản 2D khi không có WebGL) vẽ từ luồng hoạt động agent chuẩn hoá trên máy; chỉ tên tool, phòng, số đếm rời máy. |
| [0019 Tầng sinh hoạt và trò chuyện](./adr/0019-office-living-floor-and-resident-talks.md) | Bị thay thế 23/11/2026 bởi ADR 0027. Nhân vật sống 24/7 theo lịch giờ người xem, bỏ tan ca, trò chuyện viết sẵn điền bằng dữ kiện chuẩn hoá, ngủ gật khi kẹt. |
| [0021 Văn phòng một mặt bằng và cache tài sản](./adr/0021-office-single-plan-and-asset-cache.md) | Bị thay thế 23/11/2026 bởi ADR 0027. Bốn khu trên một mặt bằng, bỏ thang máy và thanh tầng, tài sản bake theo khu, cache bền ở máy người xem |
| [0027 Quan sát bằng Live Map](./adr/0027-observatory-live-map.md) | Live Map 2D thay văn phòng 3D: mỗi chuyển động là một sự kiện thật của dòng thời gian Observatory trên máy, trạm tính trong bộ lọc riêng tư, khung sự kiện không mang nội dung, rảnh 0 khung hình, cấm nới CSP, điểm nghẽn là quy tắc ở agent. Phần hình ảnh thay bởi ADR 0029 rồi 0030. |
| [0033 Phiên bản hồ sơ Danh bạ](./adr/0033-contact-profile-versions.md) | Mỗi hồ sơ có `revision` và `incarnation`; kết quả phân tích và form không đè lên thay đổi chưa thấy; dữ liệu tạm của lượt tự hết hạn; một thứ tự khoá; web tách người đang chờ khỏi người của bản phân tích. Thay một phần bởi ADR 0046. |
| [0034 Mã người trong chữ AI viết](./adr/0034-name-marks.md) | Lưu mã, hiện tên hiện tại; một luật quyết định ai được nêu tên cho AI, giữ lại cả đoạn và báo cho chủ; nhắc việc theo giữ chỗ, gửi, hoàn tất. Đã bật từ 01/12/2026 Thay một phần bởi ADR 0046. |
| [0032 Trợ lý trả lời và hồ sơ Danh bạ](./adr/0032-reply-assistant-contact-profiles.md) | Chỉ chạy khi chủ mở chat Telegram, trên máy tunelo của chủ, với công cụ chỉ đọc theo danh sách tên (chat, Knowledge Base, Hành Trình, Localman); câu hỏi cần repo dự án thành prompt cho AI của repo; server giữ kết quả, AI không gửi tin; hồ sơ Danh bạ tách khỏi `contacts` và không nối Telegram với Zalo. Thay một phần bởi ADR 0046. |
| [0031 Chụp màn hình native](./adr/0031-screen-capture.md) | `tunelo-capture` (Rust) chụp ảnh đóng băng mọi màn hình rồi chọn vùng, chú thích kiểu Zalo; IPC qua stdin/stdout ([giao thức](./capture-wire.md)); Windows trước; bản chụp trên web giữ làm dự phòng cho máy chưa cài `tunelo`. |
| [0030 Live Map theo bản mẫu v6](./adr/0030-observatory-machine-interior-v6.md) | Bên trong máy vẽ bằng Canvas 2D đúng bản mẫu v6 (không PixiJS, không tranh); cột phải Phiên · Chi tiết · Sự kiện; bỏ ngăn khoan sâu và thanh tua lại. Thay hình ảnh của ADR 0029. |
| [0029 Live Map là thành phố số](./adr/0029-observatory-cyber-city.md) (đã thay bởi 0030) | Thành phố isometric vẽ 100% bằng AI offline, khu đang làm sáng lên bằng lớp sáng cắt từ bản "bật đèn"; thẻ hoạt động tách Runtime khỏi p95 lịch sử, không phần trăm giả; camera theo hành động với ba chế độ; rảnh ≤ 20 khung/giây, 0 khi giảm chuyển động; agent theo dõi CI GitHub sau push. |
| [0020 Cố vấn (Jev)](./adr/0020-advisor-mascot-jev.md) | Mascot trên mọi màn, ngữ cảnh copy chỉ gửi khi người dùng đính, phiên Cố vấn chỉ đọc do tunelo ép theo (máy, thư mục, AI), Jev bằng khoá TypeSafe BYOK trên máy, chế độ tự động theo phiên. |
| [0026 MCP của phiên qua HTTP loopback](./adr/0026-session-mcp-over-loopback-http.md) | Dịch vụ tunelo tự phục vụ MCP cho phiên nó mở trên `127.0.0.1`, xác thực bằng vé phiên nằm trong biến môi trường (không argv); bỏ tiến trình `tunelo mcp` khoảng 45 MB mỗi phiên, stdio còn làm dự phòng và cho ACP. |
| [0022 Chat Bridge](./adr/0022-chat-bridge.md) | Đưa chat của ứng dụng khác (Telegram trước) vào Chat, và gửi từ Chat sang đó theo từng chat: adapter Go, người dùng ảo, đường ghi nội bộ `ImportTx`, khoá chống trùng, không tải thêm lịch sử cũ. |
| [0035 Knowledge Base trong Chat](./adr/0035-knowledge-base-in-chat.md) | Module `kb`, UUID là ngoại lệ, một lớp kiểm quyền, kho tệp `kb/`, trạng thái chuyển ngoài DB, nhật ký riêng tư, tìm kiếm PostgreSQL, trang chia sẻ không script. |
| [0036 Bảng số liệu](./adr/0036-metric-boards.md) (đã thay bởi 0049) | Module `metrics`, phạm vi theo chủ bảng; máy chủ đọc số bằng mẫu cố định, không AI; chỉ tin của bot thành số; mục thô chỉ giữ tham chiếu; AI chỉ trên máy tunelo và chỉ nhận số đã tổng hợp; bật bằng `METRICS_ENABLED` cùng danh sách chủ. |
| [0037 Đọc tin an ninh từ các nhóm](./adr/0037-threat-intel-reader.md) (đã thay bởi 0051) | Máy tunelo của chủ đọc nhóm đã bật, hỏi Jev bằng khoá của chủ (không kèm tên của chủ), giữ tin trên máy; giao cho Hành Trình bằng scope `ht:intel` ở mức `intel` độc quyền; chỉ đọc, chỉ chữ. |
| [0038 Quyền của AI trong phiên chat](./adr/0038-chat-assistant-access.md) | Quyền (phạm vi, hành động, thư mục, MCP, repo) đặt và áp dụng trên máy của chủ, tính một chỗ bằng `effectiveAccess` và chặn bằng hook `PreToolUse`; server không nhận đường dẫn; không có sandbox thì «Không hỏi» chỉ ở Toàn máy. |
| [0039 AI đọc tin an ninh để đề xuất](./adr/0039-threat-intel-ai-triage.md) (đã thay bởi 0051) | `list_intel`/`get_intel` (Hành Trình, `ht:read`) chỉ chạy trong phiên chat ở mức chỉ-đọc, đọc xong phiên thành phiên giữ tin nhắn người khác; AI chỉ đề xuất, chủ tự làm. |
| [0040 Trí nhớ AI đồng bộ mọi máy](./adr/0040-memory-sync-and-data-hub.md) | Bộ sưu tập Trí nhớ là bản gốc, phạm vi `repo:`/`machine:`, máy tunelo thu và dựng file trí nhớ của Claude Code, Codex, Antigravity; một máy giữ lease tự dọn trí nhớ không cần duyệt. |
| [0041 Nguồn tình báo trên máy chủ](./adr/0041-intel-sources-on-server.md) (đã thay bởi 0051) | Một danh sách nhóm nguồn cho tài khoản, kèm vị trí đã đọc, lưu trong Knowledge; chủ chọn một máy kéo tin có khoá Cố vấn, chỉ máy đó đọc; danh sách riêng của máy chuyển lên một lần. |
| [0042 Menu Kiến trúc](./adr/0042-architecture-menu.md) (đã thay bởi 0051) | Tin kiến trúc và giải pháp ở menu riêng, bảng riêng trong Knowledge, máy đọc riêng; Cố vấn tự duyệt nguồn, quyết định của chủ luôn thắng; vào kênh Telegram tối đa 5 lần mỗi ngày. |
| [0043 Kho tri thức của AI](./adr/0043-kb-ai-knowledge-store.md) | Máy tunelo tự ghi bài thu được vào «AI ghi», riêng tư, hoàn tác được, tối đa 50 bài mỗi ngày; mỗi bài ghi nguồn gốc, model, độ tin cậy, chủ đã xem chưa. |
| [0045 Knowledge do AI tự quản](./adr/0045-kb-ai-managed.md) | AI ghi, sửa, gộp, dọn kho; tra trước khi ghi, chủ đề dạng đường dẫn; ba mức Công khai/Thường/Bảo mật do Cố vấn chọn (Bảo mật chỉ chủ đọc); bỏ duyệt và «chưa xem»; Mục lục với pha lê và hành tinh. |
| [0046 Nháp trả lời ở panel AI](./adr/0046-reply-drafts-in-ai-panel.md) | Nháp là tool call `chat_draft_reply` vẽ thành thẻ «Nháp trả lời»; chữ thường chỉ đưa vào ô soạn tin khi có khối nháp; panel đọc hồ sơ người bằng `chat_get_contact_profiles`; bỏ chip phụ; gỡ thẻ «Trợ lý trả lời». |
| [0047 Quy tắc AI đồng bộ, mục toàn máy qua Jev](./adr/0047-ai-rules-sync-and-machine-wide-review.md) | Bảng `kb.ai_rules` (migration KB `0024`), máy tunelo đồng bộ `~/.claude/rules/` (bỏ tệp của bộ cài), quy tắc và dòng trí nhớ chung chỉ gửi khi Claude của máy đề xuất và Jev chắc chắn chọn đồng bộ; quy tắc của repo luôn ưu tiên. |
| [0048 Kênh E2E máy ⟷ máy](./adr/0048-machine-to-machine-link.md) | Máy cùng tài khoản là bên gọi được tin (danh sách máy trong heartbeat, chỉ ống cổng 22 và tin giữa phiên, xoá máy là đóng kênh); `ssh <máy>.tunelo` qua `tunelo connect` (công tắc `machine-ssh` mặc định tắt); tool `send_to_session` có thẻ duyệt, tin vào phiên đích như dữ liệu có nhãn nguồn. Chưa cài đặt. |
| [0049 Gỡ bảng số liệu](./adr/0049-remove-metric-boards.md) | Bỏ «Kinh doanh» ở web, server, agent và proto; migration `0119` xoá schema `metrics` sau khi dump riêng; bài phân tích đã ở Knowledge giữ nguyên; URL webhook cũ vẫn `410`. |
| [0050 Bộ AI: kho skill, plugin, agent](./adr/0050-ai-kit-registry.md) | Knowledge giữ plugin Claude Code của chủ sở hữu theo phiên bản; AI đề xuất qua MCP, máy tunelo kiểm rồi Jev quyết định; máy tunelo đẩy bản duyệt vào marketplace GitHub private (máy chủ không giữ khoá GitHub), cài và bật plugin theo repo; hàng bên thứ ba chỉ ghi danh sách. Máy chủ đã có (bảng `kb.ai_kit_*`, migration KB `0025`, công cụ MCP `kb_kit_*`), máy tunelo đã cài; web có «Bộ AI» (`/kb/ai-kit`: danh sách plugin, duyệt/từ chối đề xuất, tệp và diff giữa hai bản, rollback, bảng máy). Nghiệm thu đủ trên một máy ngày 16/12/2026. |
| [0044 Bot Tình báo, Knowledge tinh gọn](./adr/0044-intel-bot-and-lean-knowledge.md) (phần tin và bot «Tình báo» đã thay bởi 0051) | Nhiều bot hệ thống theo vai; bot «Tình báo» là nơi xem tin (tin nóng, tóm tắt, nút, lệnh), chữ người lạ là chữ thuần, push không mang chữ tin; Knowledge bỏ Nguồn dữ liệu và Bộ sưu tập (tên bộ cũ thành thẻ, migration KB `0022`), gom trí nhớ vào «Trí nhớ AI»; Kinh doanh chỉ nguồn nhóm chat. |
| [0051 Gỡ thu thập tin và bot Tình báo](./adr/0051-remove-news-collection.md) | Bỏ tin an ninh, tin Kiến trúc và bot «Tình báo» ở web, server, agent và proto; migration KB `0027` và migration `0120` xoá mọi bảng của chúng và các bài tóm tắt tuần, ghi chú mẫu trong Knowledge, không dump; bot bị xoá cùng chat riêng của nó; kênh Telegram đã rời trước (migration KB `0026`). |
| [0052 Chỉ giữ tệp chép từ app khác 7 ngày](./adr/0052-synced-file-retention.md) | Tệp chép từ Telegram và Zalo bị bỏ khỏi tin sau 7 ngày (tin thành dòng chữ như khi kho đầy, việc dọn tệp xoá tệp); tệp còn dùng ở chỗ khác thì giữ; tin Telegram có nút **Tải lại** (`RestoreBridgeFile`), tin Zalo không tải lại được; migration `0121`. |
| [0053 AI ở terminal tra Knowledge, đếm lượt đọc](./adr/0053-knowledge-in-terminals-and-read-counts.md) | `tunelo mcp --knowledge` chỉ có bốn công cụ đọc Knowledge cho Claude Code mở ngoài tunelo; `kb.ai_searches` và `kb.ai_reads` (migration KB `0028`) đếm lượt tìm, lượt đọc từng bài theo ngày và bên gọi, không lưu câu tìm. |

Đổi một quyết định: viết ADR mới mang số kế tiếp, ghi ADR cũ là "Bị thay thế bởi ADR NNNN" trong dòng trạng thái, và làm theo mục "Cách thay đổi" của ADR cũ.

## Đặc tả

- [Fold tiếng Việt](../spec/vi-fold/SPEC.md): đặc tả và bộ test vector mà bản TypeScript và Go cùng phải pass.
- [Bot API](../spec/bot-api/openapi.yaml) (OpenAPI 3.1, kèm [`format.md`](../spec/bot-api/format.md)); bắt đầu nhanh cho người viết bot: [`bot-api/`](./bot-api/README.md) (token, long poll, webhook, kiểm chữ ký HMAC).
- [Menu Cài đặt](./settings-menu.md): mọi mục mở trong khung Cài đặt (menu luôn còn), mục có trang con dùng tab ngang, biểu mẫu là trang chứ không phải hộp thoại; quy tắc cho mục thêm sau này.

## Quyền riêng tư

- [Danh mục dữ liệu cá nhân](./privacy/data-inventory.md): dữ liệu app chat giữ, nơi lưu, thời hạn, cơ sở pháp lý (Nghị định 13), xuất và xoá dữ liệu.
- [Trang chính sách công khai](./privacy/legal-pages-draft.md) (`/privacy`, `/terms`, `/delete-account`): Jev duyệt phát hành 20/10/2026, từng khẳng định kèm nguồn và các mục còn thiếu.

## App mobile

- [App iOS và Android](./mobile-app.md): build, chạy, luồng đăng nhập, khác web và phần chưa làm.
- [Hồ sơ store](./store/listing.md): nội dung App Store và Google Play, nhãn quyền riêng tư, Data safety, xếp hạng tuổi, ghi chú cho người duyệt, ảnh chụp màn hình và việc người sở hữu còn phải làm.

## Vận hành

- [Trình sửa Office của Knowledge](./kb-office.md): `kb-office` (ranuts/document) ở tên miền riêng, cách dựng lại đúng bản đang chạy kèm bản vá, deploy tay, nginx, giao thức nhúng, AGPL.
- [Xoay vòng khoá](./operations/key-rotation.md): đổi `SESSION_KEY` không đăng xuất ai (`SESSION_KEY_PREVIOUS`, role `reseal`), đổi secret OIDC, mật khẩu database, và các khoá không được đổi.

## Kế hoạch

Kế hoạch triển khai và nhật ký quyết định nằm ở [`plans/dattqh/261013-0448-chat-platform-v1/plan.md`](../plans/dattqh/261013-0448-chat-platform-v1/plan.md). Đó là bản ghi theo thời điểm, không phải tài liệu thường trực; khi plan và ADR khác nhau, ADR là quyết định hiện hành.
