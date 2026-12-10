# Deploy chat (chat.hoandat.com)

Giai đoạn 1 của hạ tầng: app chat chạy chung server `<SERVER_65_IP>` với IdP, Localman và các app khác, theo quy ước của server đó (pm2, nginx một file mỗi host, không Docker Compose). Vận hành hằng ngày qua skill [`chat-ops-prod`](../.claude/skills/chat-ops-prod/SKILL.md). Khi tải chạm ngưỡng thì chuyển lên cụm riêng (plan, Phase 13 giai đoạn 2).

## Thành phần

| Thành phần | Vị trí |
|---|---|
| DNS (Cloudflare, zone `hoandat.com`) | `chat` → `<SERVER_65_IP>`, proxied. Webhook không cần bản ghi riêng: nằm ở `https://chat.hoandat.com/hook/…`, vì Universal SSL miễn phí của Cloudflare chỉ phủ `*.hoandat.com`, không phủ host cấp hai như `hook.chat.hoandat.com` (quyết định 2026-10-15). `*.chat` (bot) thêm khi có release cần. `media-chat` → `<SERVER_65_IP>`, proxied: host media tạm thời (R3), host cấp một nên Universal SSL phủ được; trước R9 chuyển sang domain đăng ký riêng (ADR 0010) |
| TLS | Let's Encrypt `chat.hoandat.com` + `*.chat.hoandat.com`, DNS-01 Cloudflare với token Zone:DNS:Edit đã có trên server (`/etc/letsencrypt/cloudflare-localman.ini`), gia hạn bằng timer certbot kèm `systemctl reload nginx` ([`issue-cert.sh`](../infra/chat/issue-cert.sh)). Chứng chỉ trên không phủ `media-chat.hoandat.com`: host này có chứng chỉ Let's Encrypt riêng ở `/etc/letsencrypt/live/media-chat.hoandat.com/` |
| Release | `/opt/chat/releases/<id>/{server,web,nginx}`, id = giờ UTC + commit 12 ký tự (commit phải sạch và đã lên `origin/main`, `infra/chat/deploy.sh` từ chối nếu không), symlink `/opt/chat/current`; giữ 5 bản |
| Process | pm2 `chat-api` ([`ecosystem.config.cjs`](../infra/chat/ecosystem.config.cjs)), một instance, user hệ thống `chat`, binary Go tĩnh `server -role api -env-file /opt/chat/.env`, nghe `127.0.0.1:4600`, restart khi vượt 700 MB (`GOMEMLIMIT=450MiB`; ảnh được giải mã trong process với ngân sách 256 MiB, xem [Media](#media-r3)). Gateway realtime (WebSocket `/ws`) chạy trong chính process này, không có process hay cổng riêng |
| nginx | `/etc/nginx/conf.d/chat-http.conf` (log format bỏ query, zone rate limit; cài một lần) và `/etc/nginx/conf.d/chat.hoandat.com.conf` (mỗi release mang bản của nó, [`nginx/`](../infra/chat/nginx/)). Web tĩnh từ `current/web`, `/rpc/` và `/auth/` tới API, `/ws` tới API với header `Upgrade`/`Connection` (timeout đọc 75 s, rate limit handshake theo zone riêng `chat_ws` 10 r/s, burst 200, khai báo ngay trong conf của site nên không phải cài lại `chat-http.conf`; đừng khai báo `chat_ws` lần nữa ở `chat-http.conf`), `/healthz` công khai. `/hook/` (webhook) chỉ nhận `POST`, tới API không kèm cookie, zone rate limit riêng `chat_hook` 50 r/s mỗi IP (burst 200, khai báo trong conf của site như `chat_ws`), body tối đa 128 KiB ở nginx (app giới hạn 64 KiB và tự trả 413 để còn đếm), access log ghi `/hook/<id>/[redacted]` thay cho đường dẫn chứa secret (log format `chat_hook`); URL webhook cũ của bảng số liệu `/hook/m/<id>/<token>` đi cùng location này và nay trả `410 Gone` mà không đọc thân ([ADR 0044](./adr/0044-intel-bot-and-lean-knowledge.md)); access log ghi `/hook/[redacted]` vì token 32 ký tự không khớp mẫu định dạng của map, error log của nginx tắt cho location này vì nginx chép dòng request vào đó. CSP `connect-src` có `wss://chat.hoandat.com` và `wss://*.tunnel.hoandat.com` (AI Agent nối tới máy riêng qua tunnel Tunelo, ADR 0013). `/machine-api/` (lời gọi của `tunelo`) tới API không kèm cookie, zone riêng `chat_machine` 5 r/s mỗi IP; `PostMetricsAnalysis` (bản phân tích bảng số liệu, [ADR 0036](./adr/0036-metric-boards.md)) có location riêng với body tối đa 128 KiB (app nhận tới 96 KiB), các lời gọi còn lại giữ 16 KiB; location `PostMetricsAnalysis` là đổi conf nginx, đi cùng bản có phase 7 (deploy cài conf của release, `nginx -t` trước); `RegisterMachine` thêm zone `chat_machine_register` 10 r/phút mỗi IP và `chat_machine_register_all` 120 r/phút cho cả site (khai báo trong conf của site). `POST /api/account-notices` (thông báo bảo mật từ máy chủ IdP, ADR 0015) tới API không kèm cookie, dùng chung zone `chat_machine`, body tối đa 16 KiB ở nginx (app giới hạn 8 KiB). `POST /api/idp/account-deleted` (máy chủ IdP báo tài khoản đã xoá, ADR 0016) cấu hình như `/api/account-notices`, thêm `proxy_read_timeout 120s` vì app xoá xong mới trả lời. `/agent/install.sh` và `/agent/install.ps1` trả text thuần, thiếu file thì 404 (không rơi về `index.html`); `script-src` có `'wasm-unsafe-eval'` và hash `sha256` của script theme inline trong `index.html` (script chung của `@achoo254/app-shell`, đặt `data-theme` trước lần vẽ đầu; nâng gói mà script đổi thì `apps/web/test/theme-bootstrap.test.ts` báo lỗi và in hash mới cho cả bốn chỗ `script-src`); thêm hash của script ngôn ngữ inline (`apps/web/vite-lang-bootstrap.ts`, đặt `<html lang>` theo lựa chọn chung để màn chờ nói đúng tiếng; script đổi thì `apps/web/test/lang-bootstrap.test.ts` in hash mới); beacon Cloudflare Web Analytics (Cloudflare tự chèn, không cookie, trang quyền riêng tư có ghi) được `script-src https://static.cloudflareinsights.com` và `connect-src https://cloudflareinsights.com` và có `worker-src 'self'` (SQLite wasm với OPFS chạy trong worker cùng origin). Location `/observatory/` (tranh Live Map cũ) và `/office/` (văn phòng 3D cũ) đã bỏ: Live Map vẽ bằng code ([ADR 0030](./adr/0030-observatory-machine-interior-v6.md)); bản conf không còn location `/observatory/` chỉ có hiệu lực ở lần deploy conf nginx kế tiếp, trước đó location cũ vô hại (tệp không còn, trả 404). Đây là đổi conf nginx nên theo luật deploy root một lần, phát hành cùng bản web có Live Map: sao lưu hai bản conf (`/etc/nginx/conf.d/` và `/opt/chat/infra/nginx/`), chép bản mới, `nginx -t` rồi mới reload nginx, không đổi release |
| nginx media | `/etc/nginx/conf.d/media-chat.hoandat.com.conf` ([bản trong repo](../infra/chat/nginx/media-chat.hoandat.com.conf)), chỉ được cài khi chứng chỉ của host đã có. Chỉ mở `GET/HEAD /f/<token>` (tải, Range, không buffer, zone `chat_media` 100 r/s, tối đa 64 kết nối mỗi IP), `PUT /u/<token>` (part upload ở chế độ proxy, tối đa 16 MiB, zone `chat_media_upload`), `PUT /u/kb/<token>` (tệp KB nguyên khối, tối đa 26 MiB để app tự trả 413 quá 25 MB, cùng zone; chỉ cần khi bật `KB_ENABLED`, cài bằng root như mọi lần đổi conf), `/healthz`; còn lại 404. Tải tệp KB đi qua `GET/HEAD /f/kb/<token>` của location `/f/`. Không cookie hai chiều; access log ghi `/f/[token]` (log format `chat_media`), error log tắt cho hai location có token. File do app đọc và stream sau khi kiểm token (nginx không đọc thư mục media, không dùng `X-Accel-Redirect`). CSP của `chat.hoandat.com` cho phép `img-src`/`media-src`/`connect-src` tới `https://media-chat.hoandat.com`; `img-src` thêm `https://lh3.googleusercontent.com` và `https://avatars.githubusercontent.com` cho ảnh tài khoản IdP (Google, GitHub) trên nút menu tài khoản |
| Lưu media | Thư mục `/opt/chat/media` trên chính server (`MEDIA_ROOT`, `chat:chat` 0750, file 0640): `objects/` (file và các cỡ ảnh), `uploads/` (part của upload dở), `tmp/` (file đang ghi; ghi xong mới `fsync` và đổi tên). Tên file do server sinh (uuid), không lấy từ người dùng. Driver S3 (iNET Object Storage) vẫn có trong code, bật bằng `MEDIA_STORAGE=s3` khi chuyển |
| Realtime | WebSocket cùng origin `wss://chat.hoandat.com/ws`, qua Cloudflare (proxied, WebSocket bật sẵn, cắt kết nối im lặng sau 100 s; heartbeat của app là 25 s). Handshake kiểm `Origin` và cookie phiên như `/rpc`; giao thức ở [`server/README.md`](../server/README.md#realtime-ws) |
| Database | PostgreSQL 16.8 dùng chung của server (cổng 5432, chỉ localhost), database và role `chat` riêng (role `chat` là chủ database), hai dòng `pg_hba` scram-sha-256 của chat đặt trước các dòng `ident` chung. Cần gói `postgresql-contrib` cho extension `pg_trgm` của tìm kiếm (migration tự tạo, xem dưới) |
| Cấu hình | `/opt/chat/.env` (root:chat, 640), mẫu [`.env.production.example`](../infra/chat/.env.production.example); không bao giờ sync từ máy dev |
| Backup | [`backup-chat-db.sh`](../infra/chat/backup-chat-db.sh), cron 02:50 (`/etc/cron.d/chat-backup`), và trước mỗi lần kích hoạt release; giữ 10 bản mới nhất cùng bản mới nhất của mỗi ngày UTC trong 14 ngày gần nhất trong `/opt/chat/backups` |
| Log | pm2 `/var/log/chat/api.{out,err}.log` (thư mục thuộc root vì daemon pm2 và cron backup chạy bằng root; pm2-logrotate của server xoay), nginx `/var/log/nginx/chat.hoandat.com.{access,error}.log`. Secret của webhook không có trong log nào: nginx ghi đường dẫn đã che, app chỉ ghi `hook_id` |

## Lần đầu

1. IdP: thêm `CHAT_WEB_URL` và `CHAT_WEB_CLIENT_SECRET` vào `/var/www/hoandat-auth/.env` (secret sinh trên server), deploy IdP theo `auth-next/docs/deployment-guide.md`; cùng giá trị secret ghi vào `/opt/chat/.env` dưới tên `OIDC_CLIENT_SECRET`.
2. DNS `chat.hoandat.com` proxied.
3. Đồng bộ `infra/chat/` lên `/opt/chat/infra/`, chạy `bash /opt/chat/infra/issue-cert.sh` rồi `bash /opt/chat/infra/setup-server.sh` (user, thư mục, role/database Postgres, `pg_hba`, `SESSION_KEY`, `DATABASE_URL`, cron backup, conf nginx cấp http).
4. Deploy lần đầu như mục dưới.

Deploy qua workflow không đổi được conf nginx hay script trong `/opt/chat/infra` (xem [Các lần sau](#các-lần-sau)). Release nào đổi `infra/chat/` (conf nginx và CSP, `activate-release.sh`, `smoke.sh`, `ecosystem.config.cjs`, `setup-server.sh`, file mới như `sw-kill-switch.js`) thì **phải deploy bằng root một lần**; trước đó deploy qua workflow dùng conf và script cũ, nên route mới rơi vào web tĩnh hoặc bước kiểm của `activate-release.sh` trượt và tự trở lại release trước. Release chỉ đổi code và migration thì deploy như các lần sau.

### Ràng buộc lâu dài

- Migration chỉ thêm (expand): binary trước vẫn chạy trên schema mới, nên rollback code (`switch-release.sh`) không cần đụng dữ liệu.
- Tìm kiếm chuỗi con cần extension `pg_trgm` (gói `postgresql-contrib`). Migration tự chạy `CREATE EXTENSION IF NOT EXISTS pg_trgm` bằng role `chat`: extension trusted (Postgres ≥ 13), chủ database tạo được mà không cần superuser. Thiếu contrib (`is not available`) hoặc thiếu quyền `CREATE` trên database (SQLSTATE 42501) thì transaction của migration rollback, `activate-release.sh` dừng ở bước migrate trước khi đổi `current`, release cũ chạy tiếp. Xử lý: cài contrib, hoặc tạo extension bằng quyền admin một lần (`sudo -u postgres psql -d chat -c 'CREATE EXTENSION IF NOT EXISTS pg_trgm'`), rồi deploy lại.
- Web gọi `/rpc/` bằng cả JSON của Connect (`Content-Type: application/json`) lẫn `application/proto`; thêm lọc request ở nginx hay Cloudflare cho `/rpc/` thì phải cho qua cả hai.
- `OUTBOUND_DENY_CIDRS` phải đặt ở production (`OUTBOUND_DENY_CIDRS=<SERVER_65_IP>` trong `/opt/chat/.env`): IP hoặc dải CIDR mà webhook của bot và xem trước link không bao giờ gọi tới. Thiếu biến thì server vẫn chạy và vẫn chặn địa chỉ công khai trên network interface của máy, nhưng URL webhook trỏ thẳng vào `.65` (bản ghi DNS không proxy của app khác cùng máy) đi ra từ chính `.65`, qua được luật "chỉ IP Cloudflare" và các `allow <IP server>` của vhost khác. Kiểm log khởi động `outbound requests refuse these ranges` có `<SERVER_65_IP>/32`.
- Chat Bridge ([ADR 0022](./adr/0022-chat-bridge.md), [vận hành](./operations/chat-bridge.md)): tắt mặc định, bật bằng `BRIDGE_ENABLED=true` cùng `TELEGRAM_API_ID` và `TELEGRAM_API_HASH` (đặt cùng nhau) trong `/opt/chat/.env`, rồi reload `chat-api`. Migration `0042` chỉ thêm bảng `external_*` và cột `users.external_source`. Bridge chạy trong `chat-api`, không thêm process.
- Bảng số liệu ([ADR 0036](./adr/0036-metric-boards.md)): tắt mặc định. Bật bằng `METRICS_ENABLED=true` cùng `METRICS_OWNER_IDS=<id>[,<id>…]` (user id của Chat, cách nhau bằng dấu phẩy, tối đa 100) trong `/opt/chat/.env`, rồi reload `chat-api`. Chỉ các tài khoản trong danh sách dùng được; bật mà danh sách rỗng thì không ai dùng được và log khởi động có `METRICS_OWNER_IDS is empty`. Migration `0105` chỉ thêm schema `metrics`, `0106` thêm cột cho nguồn chat, `0107` thêm thiết lập chỉ số, bảng `conflicts` và `alerts` (đều chỉ thêm); đi xuống bị từ chối khi còn bảng, nguồn chat, cảnh báo hay xung đột nào. Migration `0115` là migration thu hẹp (contract): xoá nguồn tệp, webhook, nhập tay và bỏ bảng, cột chỉ chúng dùng, nên binary trước không chạy được trên schema mới; xuất các dòng đó ra ngoài repo và backup DB trước khi deploy, và đừng quay code về release trước 0115 ([ADR 0044](./adr/0044-intel-bot-and-lean-knowledge.md)). Cảnh báo mới đi qua Web Push sẵn có (cần `WEB_PUSH_VAPID_PRIVATE_KEY`). Bộ đọc nguồn chạy trong `chat-api` (con trỏ outbox `metrics`), không thêm process.
- `BOT_WEBHOOK_ALLOW_LOCAL` chỉ dùng khi `CHAT_ENV=development`; đặt ở production thì server không khởi động.
- Cấp lại token, xoá bot và đặt hay đổi webhook ở Developer Console cần đăng nhập IdP trong 10 phút gần đây (ADR 0006): web gửi `/auth/login?reauth=1`, server gửi `prompt=login` và `max_age=600` rồi lưu `auth_time` của ID token vào phiên mới. IdP không trả `auth_time` thì mọi thao tác đó trả `reauth_required`.
- Secret webhook của bot mã hoá bằng `SESSION_KEY`; khoá ký init data của Mini App và khoá mã xác nhận của MCP dẫn xuất từ khoá này. Đổi `SESSION_KEY` theo [runbook xoay vòng khoá](./operations/key-rotation.md); bỏ khoá cũ mà không qua runbook thì mỗi lần giao webhook lỗi `secret_unreadable` tới khi chủ bot lưu lại webhook.
- Bot Trợ lý: khi khởi động, `chat-api` tạo hoặc cập nhật bot `tro_ly_bot` (tên `<shortName> Trợ lý` lấy từ `brand.config.json`, bản sao `server/internal/brand/brand.json` sinh bằng `pnpm brand:gen`), log `assistant bot ready`. Một tài khoản đã giữ username đó thì app vẫn chạy nhưng không có Trợ lý, log `assistant bot is off: another account holds its username`; đổi username tài khoản đó rồi reload. Góp ý gửi Trợ lý chỉ đọc được khi đặt `CHAT_OPERATOR_USER_IDS` ([Tài khoản vận hành](#tài-khoản-vận-hành-kiểm-duyệt)).
- App iOS/Android đổi code qua location `= /rpc/app.v1.AuthService/ExchangeNativeCode` (zone `chat_auth`) của `chat.hoandat.com.conf`; `NATIVE_SIGN_IN` mặc định `on`.
- Mini App cần `frame-src https:` trong CSP của `chat.hoandat.com.conf`; thiếu thì trình duyệt chặn mọi iframe Mini App (app vẫn chạy).
- MCP ([ADR 0012](./adr/0012-mcp-endpoint.md)): resource là `CHAT_PUBLIC_URL` + `/mcp`. IdP phải chạy bản có resource `https://chat.hoandat.com/mcp` (`auth-next`, `CHAT_MCP_SCOPES`) trước, nếu không client MCP nhận `invalid_target` khi xin token. Kiểm sau deploy: `curl -s https://chat.hoandat.com/.well-known/oauth-protected-resource/mcp` trả JSON có `resource` đúng, `curl -si -X POST https://chat.hoandat.com/mcp` trả `401` kèm `WWW-Authenticate: Bearer … resource_metadata="…"`.
- Một tenant ([ADR 0013 Đơn tenant](https://github.com/achoo254/auth-next/blob/main/docs/decisions/0013-single-tenant.md) của `auth-next`): server không đọc `TENANT_ID` (tenant luôn `primary`, dữ liệu không đổi), `TENANT_DOMAIN` giữ nguyên.
- Service worker: `/sw.js` và `index.html` phải trả `Cache-Control: no-cache` (nếu không trình duyệt giữ worker cũ lâu hơn), CSP phải có `worker-src 'self'`. Rollback về release không có `sw.js` cần kill switch ([Rollback](#rollback)).

### Máy (tunelo)

- `TUNELO_GRANT_REVOKE_URL` (mô tả ở [`server/README.md`](../server/README.md)) phải đặt ở production. Thiếu biến thì máy bị xoá trên web vẫn bị Chat từ chối, nhưng grant `tunelo-agent` của nó ở IdP không bị thu hồi cho tới khi đặt biến (ADR 0013, "Tài khoản là gốc tin cậy").
- Script cài trong web (`apps/web/public/agent/install.sh`, `install.ps1`) ghim một bản tunelo đã phát hành. Sau tag `tunelo-v<version>`, đợi workflow phát hành xong hết (cả notarize macOS), chạy [`pin-release.ts`](../apps/agent/scripts/pin-release.ts) với `SHA256SUMS` của release rồi mới đẩy lên `main`. Lần deploy kế tiếp đưa đầu `main` lên prod, nên không để trên `main` thay đổi script cài mà pin còn trỏ bản cũ khác định dạng: script đó báo không tải được và không cài gì.
- Đổi giao thức giữa máy, Chat và IdP (như tunelo 3.0): tag và đợi release → ghim script cài → deploy `auth-next` → sao lưu DB Chat, deploy server và web Chat cùng một release → deploy Localman. Máy chạy bản dưới `MinAgentVersion` ngoại tuyến cho tới khi chủ chạy lại lệnh cài.
- Thẻ phân tích của trợ lý trả lời đã gỡ ([ADR 0046](./adr/0046-reply-drafts-in-ai-panel.md)): location nginx riêng của `PutChatAnalysis` đã bỏ ngày 10/12/2026 bằng thao tác root (deploy qua CI thay conf của release bằng bản đã duyệt ở `/opt/chat/infra/nginx`, nên đổi conf không đi theo deploy thường): sao lưu ba bản conf vào `/opt/chat/backups/nginx-<giờ>/`, chép bản mới vào `/opt/chat/infra/nginx`, release hiện tại và `/etc/nginx/conf.d/`, `nginx -t` rồi reload. Lời gọi đó giờ rơi vào location chung `/machine-api/` và nhận 404 (`unimplemented`). Ghi chú cũ bên dưới chỉ còn để tra lịch sử. Migration `0117` xoá bảng của thẻ (lượt chạy, bản phân tích, việc còn mở, vai đoán, kết quả nháp, cảnh báo trần) và cột trần, cách chạy, model; trước khi deploy đã dump riêng các bảng đó ra `/opt/chat/backups/reply-analysis-retired-*.dump` ngoài bản sao lưu thường. Quay về server trước 0117 thì down tạo lại bảng rỗng.
- Trợ lý trả lời ([ADR 0032](./adr/0032-reply-assistant-contact-profiles.md)) cần tunelo 3.46.0 trở lên và location nginx của `PutChatAnalysis`: deploy server và web → cài conf nginx bằng root → phát hành tunelo → ghim script cài và deploy lại. Máy không cần cấu hình gì thêm (từ 3.46.0 bỏ thư mục khoá công việc). Từ tunelo 3.52.0 (server có migration `0100` và `0101`), lượt phân tích đọc mọi tin mới, tối đa 400 tin; deploy server trước. Bản tunelo cũ vẫn chạy nhưng chỉ đọc 60 tin. Nếu quay về server cũ hơn, kết quả ghi trên server đó, kể cả của lượt bắt đầu trên server mới, không lưu khoảng chưa đọc, nên các tin trong khoảng đó không còn được báo.

Bản ghi deploy cũ: git log của file này.

## Các lần sau

Mặc định deploy khi gọi (từ 25/11/2026; trước đó mỗi lần push lên `main` là deploy): push lên `main` chỉ chạy `ci`; xong một việc thì gọi workflow [`deploy`](../.github/workflows/deploy.yml) một lần, bằng `gh workflow run deploy.yml` hoặc `tools/deploy-prod.sh` của workspace `hoandat-app` (gọi rồi chờ kết quả). Mỗi tối 22:10 (giờ Việt Nam) workflow tự chạy và chỉ deploy khi `main` đã đi trước lần deploy thành công gần nhất, để việc trong ngày không ai deploy vẫn lên prod. Workflow lấy đầu `main` (không chờ `ci`), build release trong một job không có key deploy, rồi job deploy tải lên `/opt/chat/incoming/<id>` bằng user `chat-deploy` rồi gọi lệnh sudo duy nhất user này có, `/usr/local/sbin/chat-activate-incoming <id>` ([`activate-incoming.sh`](../infra/chat/activate-incoming.sh)). Lệnh đó **chép** bản upload (đọc bằng `chat-deploy`, `tar`) vào một thư mục `mktemp -d` chỉ root vào được trong `/opt/chat/staging` rồi xoá bản upload, chỉ kiểm và sửa bản chép (luồng chép tối đa 2 GiB và 600 giây; từ chối symlink, hard link và file đặc biệt trước mọi `chmod`; mọi thứ phải thuộc `root:root`, không ai khác ghi được và không có bit setuid/setgid; `/opt/chat` và `/opt/chat/releases` bị ép về `root:root`, không ai khác ghi được), chuyển bản chép sang `/opt/chat/releases`, thay conf nginx bằng bản trong `/opt/chat/infra/nginx` (bản upload không đổi được nginx), rồi chạy `activate-release.sh`; sau đó cài bản đóng gói tiến trình phụ Zalo (code, chạy bằng user `zalo`) còn danh sách host tường lửa `hosts.conf` của release chỉ được so với bản đang cài và in cảnh báo khi khác; cuối cùng workflow chạy `smoke.sh`.

Bản upload **không đổi được máy chủ**: không file nào của bản upload chạy bằng root (binary chạy migration bằng user `chat`, API chạy bằng `chat` qua pm2), còn script và conf nginx trong `/opt/chat/infra`, danh sách host tường lửa Zalo và chính lệnh `chat-activate-incoming` chỉ đổi qua deploy bằng root bên dưới. Lý do: khoá deploy nằm trên GitHub; nếu lộ, bản upload không được là đường lên root.

- User `chat-deploy`: tạo bằng `bash /opt/chat/infra/setup-deploy-user.sh < chat-deploy.pub` (key ed25519, `authorized_keys` có `restrict`; sudoers chỉ cho một lệnh và thêm `/usr/local/bin`, nơi có `pm2`, vào `secure_path` của riêng user này).
- GitHub secret: `CHAT_DEPLOY_SSH_KEY` (private key, nạp qua stdin của `gh secret set`, không lưu trên máy dev), `CHAT_DEPLOY_KNOWN_HOSTS` (host key của server) và `CHAT_DEPLOY_PORT` (cổng SSH của server), cùng `CHAT_DEPLOY_HOST`, đều trong environment `production`.
- Script trong `/opt/chat/infra` (gồm cả bản cài cho sudo) chỉ đổi qua deploy bằng root bên dưới; khi sửa `infra/chat/` thì chạy deploy root một lần, rồi chạy lại `setup-deploy-user.sh < /dev/null` nếu `activate-incoming.sh` đổi. Deploy root cũng cài `zalo-sandbox/hosts.conf` (`install-from-release.sh install-hosts /opt/chat/infra/zalo-sandbox/hosts.conf`, cùng phép kiểm tên dưới `zalo.me`, rồi làm mới địa chỉ); thêm host cho tường lửa Zalo vì thế cần một lần deploy root, deploy qua workflow chỉ cảnh báo.

Deploy bằng root từ gốc repo, key SSH qua thư mục tạm (cách nạp key ở skill `chat-ops-prod`):

```bash
SSH_TARGET=<user>@<SERVER_65_IP> SSH_OPTS="-i <key> -p <SSH_PORT> -o IdentitiesOnly=yes" bash infra/chat/deploy.sh
bash infra/chat/smoke.sh
```

`deploy.sh` build web và binary Linux trên máy dev, tải release lên, đồng bộ `infra/chat/`, rồi chạy [`activate-release.sh`](../infra/chat/activate-release.sh): backup DB, chạy migration bằng binary mới, cài conf nginx của release (`nginx -t` trước), đổi symlink, reload pm2 `chat-api`, chờ `/healthz`, rồi kiểm `/ws` trả 403 cho GET không có `Origin` và `POST /hook/` với hook không tồn tại trả JSON `hook_not_found`, cả trực tiếp ở `127.0.0.1:4600` lẫn qua nginx; lỗi ở bất kỳ bước nào sau khi đổi thì tự trở lại release trước. Migration chỉ thêm (expand), nên binary trước vẫn chạy được trên schema mới.

## Tài khoản vận hành (kiểm duyệt)

Hàng đợi kiểm duyệt (`ModerationService`) chỉ mở cho các user id ghi trong `CHAT_OPERATOR_USER_IDS` của `/opt/chat/.env`. Mặc định biến này không có, nên không ai là người vận hành. Cách cấp quyền:

1. Người được cấp đăng nhập chat một lần để có user. Lấy user id qua [`psql.sh`](../infra/chat/psql.sh): `SELECT id, username, name FROM users WHERE tenant_id = 'primary' AND username = '<username>';`.
2. Thêm vào `/opt/chat/.env` (nhiều id cách nhau bằng dấu phẩy, tối đa 100): `CHAT_OPERATOR_USER_IDS=<id>[,<id>…]`.
3. `pm2 startOrReload /opt/chat/infra/ecosystem.config.cjs --only chat-api --update-env` (process đọc lại `-env-file` khi khởi động); log khởi động ghi `operators=<số id>`. `GetSelf` của người đó trả `is_operator: true`.

Thu hồi: xoá id khỏi biến rồi reload. Mọi hành động kiểm duyệt (bỏ qua, xoá tin, cấm khỏi chat, khoá tài khoản chat, cảnh cáo, tắt webhook, gỡ khoá, xét duyệt và xác minh bot) và mọi lần luật tự động ra tay (`operator_id = 0`) ghi vào bảng `moderation_log` chỉ cho thêm (trigger chặn sửa và xoá); người vận hành xem ở Kiểm duyệt > Nhật ký và xuất CSV được.

### Ngưỡng chống spam

Đặt trong `/opt/chat/.env` (tuỳ chọn, giá trị mặc định ở [`.env.production.example`](../infra/chat/.env.production.example)); `0` tắt luật đó, đổi xong reload `chat-api` với `--update-env`:

- `ABUSE_STRANGER_CHATS_NEW` (20) và `ABUSE_STRANGER_CHATS` (50): số chat riêng mới với người chưa quen (chưa thêm mình vào danh bạ, không chung nhóm hay kênh) mỗi 24 giờ, cho tài khoản dưới `ABUSE_NEW_ACCOUNT_DAYS` (7) ngày tuổi và tài khoản lâu hơn.
- `ABUSE_REPORTERS` (3): đủ số người có báo cáo đang mở trong 30 ngày thì tài khoản tạm không nhắn được người chưa quen, tới khi kiểm duyệt đóng báo cáo.
- `ABUSE_SIGNUPS_PER_IP_HOUR` (30) và `ABUSE_SIGNUPS_PER_10MIN` (300): số tài khoản chat mới tạo ở lần đăng nhập đầu, theo IP mỗi giờ và toàn app mỗi 10 phút; vượt thì trang đăng nhập báo thử lại sau. Bộ đếm nằm trong bộ nhớ process, restart thì đếm lại.
- `CHAT_MAX_ONLINE_USERS` (1000, `0` là không giới hạn): số người khác nhau đang mở socket realtime trong process `chat-api`. Người đã online mở thêm thiết bị vẫn được; người mới vượt trần bị gateway đóng socket với mã "try again later", app giữ trạng thái "Đang kết nối…" và tự thử lại, các RPC (gửi tin, lịch sử) vẫn chạy. Con số lấy từ load test lượt 1 trên `.65` ([báo cáo](../plans/dattqh/reports/load-test-261017-1102-round1.md)).

Luật bot chạy 10 phút một lần trong `chat-api`: bot có ít nhất 20 người nhận trong 24 giờ mà từ 5% trong đó chặn bot, hoặc có từ 50 người dùng mới trong 24 giờ và gấp 10 lần trung bình tuần trước, bị hạ xuống tầng `restricted` và hiện ở đầu hàng đợi chờ xem xét. Ngưỡng này nằm trong code (`server/internal/chat/moderation_bots.go`).

## Cảnh báo vận hành (watchdog)

`chat-api` tự kiểm mỗi phút ([`server/internal/watch`](../server/internal/watch)). Một vấn đề phải còn ở hai lần kiểm liên tiếp mới báo, nên lúc deploy khởi động lại sẽ không báo nhầm. Cảnh báo vào nhóm **"Vận hành chat"**: lần đầu có vấn đề, watchdog tự tạo nhóm với operator đầu tiên trong `CHAT_OPERATOR_USER_IDS` làm trưởng nhóm, kèm nguồn cảnh báo "Giám sát" kiểu Alertmanager. Tin báo đổi tại chỗ từ firing sang resolved. Operator khác vào nhóm bằng link mời. Không có operator thì cảnh báo chỉ ghi vào log (`watch: alert firing`).

| Cảnh báo | Kiểm | Ngưỡng |
|---|---|---|
| `OutboxBacklog` | update chờ một consumer (realtime, push, bot) | quá 2 phút |
| `ErrorsInLog` | bản ghi mức ERROR của process | từ 10 trong 5 phút |
| `CertExpiring` | chứng chỉ TLS của host chat do nginx trên máy (`127.0.0.1:443`) phục vụ, không phải chứng chỉ Cloudflare ở địa chỉ công khai | dưới 14 ngày (dưới 3 ngày: critical) |
| `MemoryLow` | RAM khả dụng của máy | dưới 30% (dưới 15%: critical) |
| `DiskLow` | ổ chứa `/` và `MEDIA_ROOT` | dưới 15% trống (dưới 5%: critical) |
| `BackupStale` | bản mới nhất trong `/opt/chat/backups` | cũ hơn 26 giờ |

Watchdog không báo được khi chính `chat-api` sập. Cảnh báo cấp máy và "chat không trả lời" từ bên ngoài đặt trong OneDash (máy đã có `onedash-agent`, `vmagent`). Trạng thái cảnh báo nằm ở bảng `ops_alerts`, nguồn cảnh báo ở `ops_alert_hooks`.

### Xếp mức cảnh báo trong nhóm "Vận hành chat"

Mọi nguồn kiểu Alertmanager hay Grafana **trong nhóm này** (watchdog "Giám sát" và Alertmanager của Victoria) được xếp mức một lần cho mỗi nhóm cảnh báo (`groupKey`), nhớ ở bảng `alert_triage` (giữ 30 ngày) nên lần lặp lại hay lúc hết vẫn giữ mức cũ ([`server/internal/hooks/triage.go`](../server/internal/hooks/triage.go)). Nguồn ở chat khác không bị xếp và không gửi đi đâu.

Server không giữ khoá TypeSafe nào: khoá là khoá Cố vấn của tài khoản, chỉ nằm trên máy. Nhóm cảnh báo mới không phải `critical` được nhận ngay (2xx) rồi chờ ở bảng `alert_triage_waiting` khoảng 30 giây ([`triage_wait.go`](../server/internal/hooks/triage_wait.go)). Máy tunelo của chủ tenant (người đầu tiên trong `CHAT_OPERATOR_USER_IDS`) hoặc chủ nhóm "Vận hành chat", khi có khoá Cố vấn, hỏi server mỗi 5 giây qua `ListAlertsToTriage`, nhờ Jev chọn mức rồi gửi về bằng `SubmitAlertTriage` ([`apps/agent/src/core/alert-triage.ts`](../apps/agent/src/core/alert-triage.ts)). Một worker trong `chat-api` đăng tin ngay khi có mức, hoặc theo nhãn khi hết hạn chờ. `critical` đăng ngay, không chờ.

| Mức | Khi nào | Trong nhóm |
|---|---|---|
| Gấp | nhãn `severity=critical` (code quyết, không hỏi Jev), hoặc Jev chọn gấp | tin có rung, dòng "🔴 Mức: gấp" |
| Theo dõi | Jev chọn theo dõi, hoặc Jev chọn nhẹ mà chưa chắc (dưới 60%); không máy nào gửi mức kịp thì `severity=warning` | tin im lặng, dòng "🟠 Mức: theo dõi" |
| Nhẹ | Jev chọn nhẹ từ 60%; không máy nào gửi mức kịp thì nhãn khác | không thành tin riêng; mỗi giờ một tin im lặng "🟡 Cảnh báo nhẹ trong giờ qua" liệt kê nhóm mới hay đổi trạng thái |

Máy chỉ nhận và chỉ gửi Jev (TypeSafe) tên cảnh báo, nhãn mức, tóm tắt, máy, app và số cảnh báo, qua cùng bộ lọc gửi ra của Cố vấn. Không máy nào có khoá, máy tắt, Jev lỗi hay quá 6 giây thì sau hạn chờ xếp theo nhãn; dòng "· Jev xếp" chỉ hiện khi mức do Jev chọn. Bảng hỏng thì tin vẫn đăng như cũ (log Warn `alert triage failed`). Telegram dự phòng cho critical đi thẳng từ Alertmanager, không qua Chat (`infra/victoria/alertmanager/alertmanager.yml` của workspace).

### Tóm tắt dùng AI và cảnh báo hạn mức trong nhóm "Vận hành chat"

Máy tunelo (từ 3.37.0) của người vận hành tự soạn và gửi vào nhóm, dưới tên nguồn "Giám sát", qua `PostOpsReport` bằng machine secret ([`apps/agent/src/usage/ops-reports.ts`](../apps/agent/src/usage/ops-reports.ts), [`server/internal/hooks/ops_report.go`](../server/internal/hooks/ops_report.go)). Server không chạy AI và không giữ khoá nào; quyền gọi giống `ListAlertsToTriage` (khác thì `permission_denied "not_operator"`).

| Tin | Khi nào | Trong nhóm |
|---|---|---|
| Bản ngày | từ 21 giờ giờ máy, chỉ ngày có phiên AI; máy tắt lúc 21 giờ thì gửi khi bật lại trong ngày, quá ngày thì bỏ | tin im lặng |
| Bản tuần | tối Chủ nhật từ 21 giờ, so với tuần trước | tin im lặng |
| Hạn mức 7 ngày | vượt 80%, một lần mỗi chu kỳ | tin có rung (trừ khi nguồn để im lặng) |
| Hạn mức 5 giờ | sẽ đầy trước lúc đặt lại theo nhịp 3 giờ qua, một lần mỗi cửa sổ | tin có rung |

Bản tóm tắt chỉ có số liệu, khoá repo, mã luật của trang Hiệu quả và dòng "Máy" (server thêm, theo tên máy trong Chat; số liệu là của riêng máy đó), không tên phiên, đường dẫn hay nội dung. Tin hạn mức có thêm dòng "Tài khoản" (email agent đã che bớt, từ tunelo 3.43.0) và "Máy báo" (server thêm, theo tên máy trong Chat, với mọi bản agent). Máy báo là máy gửi trước, chưa chắc là máy dùng nhiều nhất, vì hạn mức tính chung cho cả tài khoản. Bảng `ops_reports` chỉ giữ khoá của từng tin 30 ngày (không giữ chữ): bản ngày/tuần theo người và kỳ, hạn mức theo tài khoản AI (băm email trên máy), cửa sổ và lúc đặt lại, nên hai máy cùng tài khoản chỉ ra một tin. Người có nhiều máy: bản tóm tắt lấy từ máy bật công tắc "Gửi tóm tắt vào nhóm vận hành" trong trang Hiệu quả (trong 2 ngày qua), chưa chọn thì máy đăng ký sớm nhất còn sống. Mỗi máy tối đa 10 tin trong 24 giờ (`resource_exhausted "too_many_reports"`); chưa có nhóm thì `failed_precondition "no_ops_group"` và máy thử lại sau 30 phút.

### Tín hiệu phản hồi trong nhóm "Vận hành chat"

Cùng nhóm, cùng nguồn "Giám sát" (tin dạng native qua `hooks.PostNative`); không có operator thì bỏ qua, chỉ ghi log mức Info (`watch: no operators' group`). Không cần biến môi trường hay nginx mới.

- **Góp ý mới** (Cài đặt › Góp ý qua `FeedbackService.SendFeedback`, hoặc gửi bot Trợ lý) và **báo cáo vi phạm mới** (`UsersService.Report`) báo ngay khi ghi xong: loại, tên và @username người gửi, nguồn, trích tối đa 140 ký tự của góp ý (che email, số điện thoại, token), nút mở Kiểm duyệt › Góp ý hoặc Kiểm duyệt. Báo cáo chỉ có lý do và loại đối tượng, không có nội dung tin bị báo cáo hay ghi chú của người báo cáo. Lỗi khi đăng tin chỉ ghi log Warn, góp ý và báo cáo vẫn được lưu.
- **Bản tin hằng ngày** lúc **08:00 giờ Việt Nam** (Asia/Saigon) cho ngày hôm trước: người dùng mới, số người gửi tin, số tin (của người, có chữ hoặc file), góp ý mới và số đang mở, báo cáo mới, lỗi phía trình duyệt (tổng và 3 lỗi nhiều nhất). Bảng `ops_digests` giữ ngày đã đăng nên restart không đăng lại; process tắt qua 08:00 thì lúc chạy lại đăng đúng một bản, cho ngày gần nhất bị lỡ (không đăng bù từng ngày).
- **Lỗi phía trình duyệt** (`FeedbackService.ReportClientError`, nhận cả khi chưa đăng nhập): web gửi lỗi `error`, `unhandledrejection` và lỗi render (tối đa 5 mỗi lần tải trang, mỗi loại một lần). Server che dữ liệu cá nhân (bộ lọc `logging/redact`, rồi URL, số điện thoại, số), giới hạn theo user hoặc địa chỉ, chỉ giữ số đếm theo loại lỗi và ngày ở bảng `client_errors` (tối đa 500 loại mỗi ngày, xoá sau 90 ngày).

## Kiểm tra sau deploy

`infra/chat/smoke.sh`: `/` trả 200, `/healthz` báo `"db":"connected"`, `/auth/login` chuyển tới `auth.hoandat.com` với `client_id=chat-web`, `GetSelf` không có phiên trả 401, `/ws` không có phiên trả 401, `POST /hook/` với hook không tồn tại trả `hook_not_found`, `GET /bot/v1/me` không token trả 401 `unauthorized`; khi đã cấu hình media: `https://media-chat.hoandat.com/healthz` báo `"storage":"reachable"`, `/f/<token sai>` trả 404 có `nosniff` và không `Set-Cookie`, route của app trên host media trả 404 (chưa cấu hình thì bỏ qua và in thông báo). Sau đó đăng nhập thật trên trình duyệt và xem `pm2 describe chat-api` (số `restarts` không tăng).

## Webhook (incoming)

- Admin nhóm hoặc kênh tạo webhook qua `IntegrationsService` (giao thức ở [`server/README.md`](../server/README.md#webhook-incoming-package-internalhooks)). URL dạng `https://chat.hoandat.com/hook/<hook_id>/<secret>[/slack|/alertmanager|/grafana|/gitlab]`, chỉ hiện một lần; DB chỉ giữ SHA-256 của secret.
- Tra cứu khi có người báo "cảnh báo không về" (qua [`psql.sh`](../infra/chat/psql.sh), không bao giờ cần secret):
  - trạng thái: `SELECT id, chat_id, name, format, state, disabled_reason, last_used_at FROM incoming_hooks WHERE id = '<hook_id>';` (`auto_disabled` là người tạo đã mất quyền admin; admin khác nhận lại trong app);
  - request lỗi gần đây: `SELECT created_at, reason, detail, http_status FROM hook_dead_letters WHERE hook_id = '<hook_id>' ORDER BY id DESC LIMIT 20;`;
  - bộ đếm theo giờ: `SELECT * FROM hook_counters WHERE hook_id = '<hook_id>' ORDER BY hour DESC LIMIT 24;` và `hook_failures` (lý do lỗi, kể cả `rate_limited`);
  - lịch sử quản lý: `SELECT * FROM hook_audit WHERE hook_id = '<hook_id>' ORDER BY id;` (bảng chỉ thêm, trigger chặn sửa và xoá).
- URL lộ: admin xoay secret trong app với "thu hồi ngay", hoặc tắt webhook. Người vận hành tắt khẩn cấp: `UPDATE incoming_hooks SET state = 'disabled', disabled_reason = 'by_admin', disabled_at = now() WHERE id = '<hook_id>';` (có hiệu lực ở request kế tiếp).
- Dọn mỗi giờ: khoá idempotency quá 24 giờ; nhóm cảnh báo (`notify_groups`), bộ đếm và dead letter quá 30 ngày.

## Bot API (R5)

- Bot do người dùng tạo trong Developer Console (`BotAdminService`, giao thức ở [`server/README.md`](../server/README.md#bot-api-r5-package-internalbotapi)); bot gọi `https://chat.hoandat.com/bot/v1/…` với `Authorization: Bearer <bot_id>:<secret>`. DB chỉ giữ SHA-256 của secret; token không vào log nào (chỉ nằm trong header, log format của nginx chỉ ghi `$uri`).
- Tra cứu khi có người báo "bot không nhận tin" (qua [`psql.sh`](../infra/chat/psql.sh)):
  - bot: `SELECT b.user_id, u.username, b.owner_id, b.deleted_at, b.token_hash IS NOT NULL AS has_token, b.privacy, b.next_update_id FROM bots b JOIN users u ON u.id = b.user_id WHERE u.username = '<username>';`
  - update đang chờ: `SELECT kind, count(*), min(created_at) FROM bot_updates WHERE bot_id = <id> GROUP BY kind;` (bot không gọi `getUpdates` thì update hết hạn sau 24 giờ, callback 15 phút);
  - consumer: `SELECT last_id, updated_at FROM outbox_cursors WHERE consumer = 'bots';` so với `SELECT max(id) FROM outbox;` (lệch lâu là consumer kẹt, xem log `bot update consumer failed`);
  - consent: `SELECT source, created_at FROM bot_user_consent WHERE bot_id = <id> AND user_id = <user>;` (bot gửi riêng cho người chưa có dòng này nhận `403 no_consent`).
- Tầng `verified`/`internal` (rate limit cao hơn) chỉ đội vận hành đặt: `UPDATE bots SET verified = true WHERE user_id = <id>;`.
- Token lộ: chủ bot cấp lại token trong app. Người vận hành vô hiệu hoá khẩn cấp: `UPDATE bots SET token_hash = NULL WHERE user_id = <id>;` (có hiệu lực ở request kế tiếp).

## Bot chính thức (Trợ lý)

- Bot hệ thống chạy trong `chat-api` (không token, không có trong Developer Console của ai), giao thức ở [`server/README.md`](../server/README.md#bot-chính-thức-trợ-lý-package-internalassistant). Người vận hành đọc và trả lời góp ý ở Kiểm duyệt > Góp ý (cần `CHAT_OPERATOR_USER_IDS`).
- Tra cứu (qua [`psql.sh`](../infra/chat/psql.sh)):
  - bot: `SELECT b.user_id, u.username, u.name, b.verified, b.internal FROM bots b JOIN users u ON u.id = b.user_id WHERE b.is_system;`
  - góp ý đang chờ: `SELECT id, user_id, kind, created_at, left(text, 80) FROM feedback WHERE status = 'open' ORDER BY id DESC LIMIT 20;`
  - Trợ lý không trả lời: update chờ của nó `SELECT count(*) FROM bot_updates WHERE bot_id = <id> AND NOT acked;` và log `assistant` (`assistant could not read its updates`, `assistant skipped an update`).

## Media (R3)

Giao thức và giới hạn ở [`server/README.md`](../server/README.md#media-package-internalmedia). Chưa có `MEDIA_PUBLIC_URL` trong `/opt/chat/.env` thì media tắt: app chạy bình thường, `AppConfig.upload_size_max_bytes = 0` nên client ẩn nút đính kèm, RPC media trả `failed_precondition` `media_disabled`.

Media lưu trên chính server `.65` (Jev quyết 2026-10-15): upload đi qua API của app (từng part 8 MiB `PUT https://media-chat.hoandat.com/u/<token>`, tiếp tục được), không có URL S3 ký sẵn, không cần CORS; tải xuống do app stream có Range tại `MEDIA_PUBLIC_URL`.

Bật media (một lần):

1. DNS `media-chat.hoandat.com` proxied và chứng chỉ ở `/etc/letsencrypt/live/media-chat.hoandat.com/`, gia hạn bằng timer certbot như chứng chỉ của chat. Cloudflare để SSL "Full (strict)".
2. Thêm khối `MEDIA_*` của [`.env.production.example`](../infra/chat/.env.production.example) vào `/opt/chat/.env`: `MEDIA_PUBLIC_URL`, `MEDIA_ROOT=/opt/chat/media`, `MEDIA_MIN_FREE_BYTES` (mặc định 5 GiB), `MEDIA_UPLOAD_MAX_BYTES=536870912` (512 MiB cho server dùng chung; code mặc định 2000 MiB), `MEDIA_USER_QUOTA_BYTES` (mẫu 10 GiB; code mặc định 20 GiB).
3. Tuỳ chọn: `apt install ffmpeg` rồi `MEDIA_FFMPEG_PATH=/usr/bin/ffmpeg` để server tạo poster video và waveform voice (ffmpeg đọc file cục bộ, chỉ được dùng giao thức `file`); không có thì dùng thumb, thời lượng và waveform client gửi.
4. Deploy bằng root (để có conf nginx media và thư mục `/opt/chat/media`), hoặc nếu release đã có thì `pm2 startOrReload /opt/chat/infra/ecosystem.config.cjs --only chat-api --update-env`. Kiểm: `curl -s https://media-chat.hoandat.com/healthz` trả `{"status":"ok","storage":"reachable"}`, rồi `bash infra/chat/smoke.sh`.

Vận hành:
- Dung lượng đĩa: app từ chối upload mới (`resource_exhausted` "server storage is full") và log `Error` `media disk almost full` khi upload làm chỗ trống trên đĩa của `MEDIA_ROOT` còn dưới `MEDIA_MIN_FREE_BYTES`; việc dọn mỗi 10 phút cũng log dòng này khi đĩa đã dưới ngưỡng. Xem nhanh: `df -h /opt/chat/media`, `du -sh /opt/chat/media/objects`.
- Dọn trong app mỗi 10 phút: upload dở quá 24 giờ bị huỷ (xoá part và file staging), file tạm sót lại quá 24 giờ bị xoá, file không còn tin nào và không còn xem trước link nào tham chiếu quá 24 giờ bị xoá cả bản gốc lẫn các cỡ. Tra cứu qua [`psql.sh`](../infra/chat/psql.sh): `SELECT count(*), pg_size_pretty(sum(size)) FROM files;`, `SELECT count(*) FROM uploads WHERE completed_at IS NULL;`, `SELECT * FROM media_jobs;`.
- Thu hồi: xoá tin cho mọi người làm URL tải của file trong tin đó trả 404 trong vòng 5 giây (app) và tối đa 50 giây nếu CDN đã cache (`s-maxage=50`). Cloudflare chỉ cache khi có Cache Rule cho host media (mặc định không cache vì URL không có đuôi file); bật thì giữ "Respect origin TTL".
- Người dùng báo "ảnh không tải được": URL hết hạn sau khoảng một giờ (403, client tự xin URL mới); 404 là tin đã bị xoá hoặc người xem không còn quyền. Log của app ghi `media storage unreachable` khi thư mục media không ghi được.
- Backup: dump DB hằng đêm như cũ (`backup-chat-db.sh`, trên server giữ 10 bản mới nhất và bản mới nhất của mỗi ngày trong 14 ngày: mỗi lần deploy cũng tạo một bản, nên cách giữ «14 bản mới nhất» làm ngày deploy nhiều đẩy mất các ngày trước). Không sao lưu ra ngoài server: bản sao về Mac đã thử ngày 01/12/2026 rồi gỡ theo quyết định chủ sở hữu. Việc xoá object vẫn đi qua khoá `media:object-removal` (`media.WhileRemovalAllowed`), để một bản sao lưu file sau này chỉ cần lấy khoá đó là không mất object giữa chừng.
- Chuyển sang S3 sau này: `MEDIA_STORAGE=s3` cùng `MEDIA_S3_ENDPOINT`, `MEDIA_S3_REGION`, `MEDIA_S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` (mẫu trong env). Identity chỉ cần `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`, `s3:ListBucket`, `s3:AbortMultipartUpload`. `MEDIA_UPLOAD_MODE=proxy` chạy ngay; `direct` (trình duyệt PUT thẳng tới storage) cần người có quyền cấu hình bucket đặt CORS (`AllowedOrigins` `https://chat.hoandat.com`, `AllowedMethods` `PUT`, `AllowedHeaders` `*`, `ExposeHeaders` `ETag`) và thêm origin storage vào CSP `connect-src`. File đã có trên đĩa phải được chép sang bucket trước khi đổi: `objects/<p>/<xx>/<tên>` thành key `<p>/<tên>` (bỏ thư mục chia nhỏ `<xx>`, hai ký tự đầu của tên).

## Xuất và xoá dữ liệu (Phase 12, R9)

Người dùng tự xuất dữ liệu ở Cài đặt › Tài khoản; danh mục dữ liệu và thời hạn: [`docs/privacy/data-inventory.md`](privacy/data-inventory.md). Không cần biến mới: bản xuất nằm ở `/opt/chat/media/exports` (app tự tạo, `chat:chat` 0750); đặt `DATA_EXPORT_DIR` chỉ khi muốn chỗ khác (S3 thì bắt buộc, không thì xuất dữ liệu tắt). Link tải nằm dưới `/f/export/` của host media, đã đi qua location `/f/` (log che token). Log khởi động có `"msg":"data exports","enabled":true`.

Xoá tài khoản chỉ làm ở `auth.hoandat.com/account` (ADR 0016; ADR 0018 của `auth-next`): Chat không còn nút, màn, RPC xoá hay "tự xoá khi không dùng". IdP gửi SET `account.deleted` tới `https://chat.hoandat.com/api/idp/account-deleted`; Chat xoá hẳn tài khoản ngay (nhóm và kênh tự chuyển chủ, bot bị xoá) rồi trả `202`.

Deploy lần đầu bản này:
- Migration `0038_account_deletion_at_idp.sql` chạy cùng deploy (expand-only: nới CHECK `deletion_reason` thêm `idp`, tắt `auto_delete_months` của mọi người, bỏ index tự xoá; binary trước vẫn chạy được).
- Tài khoản đang trong 30 ngày chờ xoá của luồng cũ được job xoá hẳn ngay lần chạy đầu khi `chat-api` khởi động (log `deleted accounts erased`). Xem trước khi deploy: `SELECT id, deletion_reason, deletion_requested_at FROM users WHERE deletion_requested_at IS NOT NULL AND deleted_at IS NULL;`.
- conf nginx đổi (thêm `location = /api/idp/account-deleted`), nên lần đầu phải cài conf bằng root như mọi lần conf đổi; thiếu nó thì request của IdP rơi vào web tĩnh và IdP thử lại mãi.
- Phía IdP: thêm `https://chat.hoandat.com/api/idp/account-deleted` vào `ACCOUNT_DELETED_URLS` của `auth-next`. Không có secret chung: Chat chỉ kiểm chữ ký theo JWKS của IdP và `aud` = `CHAT_PUBLIC_URL` + đường dẫn.

Vận hành:
- Bản xuất dựng từng cái một trong `chat-api`, giới hạn 4 GB file đính kèm, giữ chỗ trống `MEDIA_MIN_FREE_BYTES` trên đĩa (thiếu thì bản xuất `failed`, `error = 'disk_full'`); hết 30 ngày bị xoá trong job hằng giờ. Xem: `du -sh /opt/chat/media/exports`, `SELECT status, count(*), pg_size_pretty(sum(size_bytes)) FROM data_exports GROUP BY 1;`.
- Log của endpoint (component `accountdeleted`, không bao giờ có SET hay `sub`): `chat account erased` (xong), `no chat account` (`sub` không có trong Chat hoặc đã xoá), `erasure queued for the job` (xoá dở, job hằng giờ làm tiếp), `account deletion event rejected` (401: chữ ký, `iss`, `aud` hay hạn sai; kiểm `OIDC_ISSUER` và `CHAT_PUBLIC_URL` khớp URL IdP đang gửi).
- Tài khoản đang chờ xoá dở: `SELECT id, deletion_reason, deletion_requested_at FROM users WHERE deletion_requested_at IS NOT NULL AND deleted_at IS NULL;` (bình thường rỗng). Job hằng giờ xoá hẳn chúng (log `deleted account erased`). Dữ liệu đã xoá còn trong bản sao lưu DB tối đa 14 ngày.

## Bảo mật mạng

- Xem trước link do server tải trang người dùng dán, nên site đích thấy IP gốc `<SERVER_65_IP>` (và biết server đứng sau Cloudflare). Việc vận hành cần làm: chặn cổng 443/80 của server với mọi nguồn trừ dải IP của Cloudflare (`https://www.cloudflare.com/ips/`), để biết IP gốc cũng không vượt được Cloudflare. Chưa làm trong repo này vì firewall của server dùng chung với các app khác. Webhook tới bot cũng đi ra từ IP này. Cả hai không gọi được chính `.65` (`OUTBOUND_DENY_CIDRS`, xem [Ràng buộc lâu dài](#ràng-buộc-lâu-dài)), nên luật này không bị vượt bằng một URL trỏ về chính server.

## Web Push và cài ứng dụng (PWA)

App cài được từ trình duyệt (Cài đặt › Cài ứng dụng) và báo tin mới khi đã đóng (Cài đặt › Thông báo › Thiết bị này). Giao thức ở [`server/README.md`](../server/README.md#web-push-package-internalpush-internalwebpush). Không đổi nginx (`sw.js`, `manifest.webmanifest` và icon đã được phục vụ; push đi ra từ server tới dịch vụ push của trình duyệt qua https, không có route mới). Migration `0018_web_push.sql` chạy cùng deploy (chỉ thêm bảng, trigger, cursor `push`).

Bật Web Push trên production (một lần, bằng root):

1. Sinh khoá VAPID vào `/opt/chat/.env`: `bash /opt/chat/infra/generate-vapid-key.sh /opt/chat/.env`. Script chỉ thêm `WEB_PUSH_VAPID_PRIVATE_KEY=` khi chưa có (không bao giờ thay khoá cũ: mọi trình duyệt đã đăng ký sẽ ngừng nhận push tới khi mở app lại), không in khoá riêng, in khoá công khai để đối chiếu. `setup-server.sh` cũng gọi script này. Tuỳ chọn `WEB_PUSH_SUBJECT=mailto:<email vận hành>` (mặc định là `CHAT_PUBLIC_URL`).
2. `pm2 startOrReload /opt/chat/infra/ecosystem.config.cjs --only chat-api --update-env`; log khởi động có `"msg":"web push","enabled":true`.
3. Kiểm: đăng nhập trên Chrome, Cài đặt › Thông báo có thẻ "Thiết bị này"; bật "Thông báo khi đã đóng app", đóng tab, nhắn từ tài khoản khác: thông báo hiện, bấm vào mở đúng chat. Trên iPhone (iOS 16.4+) phải thêm vào Màn hình chính rồi mở từ đó mới bật được. Lỗi gửi xem trong log `chat-api` (`push rejected`, `push not delivered`, kèm host dịch vụ push).

Chưa có khoá thì Web Push tắt và app ẩn thẻ "Thiết bị này"; thông báo khi tab đang mở vẫn như trước. Tắt lại: xoá dòng khỏi `.env` rồi reload (subscription còn trong DB nhưng không được gửi; giữ nguyên dòng cũ nếu muốn bật lại mà không bắt người dùng đăng ký lại).

## Service worker: cập nhật

Hành vi ([`app-shell-worker.ts`](../apps/web/src/sw/app-shell-worker.ts)):

- Tải trang (`index.html`, mọi route của app) luôn lấy từ mạng trước; chỉ khi không tới được server mới mở `index.html` đã cache của build mà worker đang chạy. File trong `/assets/` (tên có hash) lấy từ cache trước.
- Worker của build mới cache xong file của nó thì thay ngay (`skipWaiting`, `clients.claim`), kể cả khi tab cũ còn mở và kể cả thay một worker đang `waiting` của bản trước (bản trước chờ tới khi đóng hết tab). Trình duyệt chỉ thấy `sw.js` mới khi kiểm tra cập nhật: mỗi lần tải trang online, và tab đang mở tự kiểm mỗi giờ và khi quay lại tab sau ít nhất 15 phút.
- nginx chỉ phục vụ `/assets/` của release hiện tại, nên worker **giữ cache của build cũ** khi còn tab chạy build đó: tab cũ vẫn tải được chunk lazy của nó. Worker hỏi từng tab đang mở đang chạy build nào (tên script entry `/assets/index-<hash>.js`) mỗi khi một tab mới mở, rồi xoá cache của build không còn tab nào chạy. Tab không trả lời (code trước bản này, tab bị đóng băng) thì giữ thêm tối đa 3 build gần nhất (`MAX_UNKNOWN_KEPT`, mỗi build khoảng 3,5 MB).
- Cache `office-assets-v1` của văn phòng 3D cũ và `observatory-assets-v1` của tranh Live Map cũ (`RETIRED_CACHES` trong [`shell-routes.ts`](../apps/web/src/sw/shell-routes.ts)) bị xoá khi worker kích hoạt; đường dẫn `/observatory/` không còn qua worker.
- Tab đang chạy build cũ hiện dòng "Đã có bản mới · Tải lại" (en: "A new version is available · Reload"); bấm thì tải lại trang và chạy build mới. App không tự tải lại (giữ bản nháp, hộp thoại đang mở). Tab mở sau deploy đã chạy build mới, không hiện dòng này.
- Rollback về release trước bản này: `sw.js` của release đó cài như một bản cập nhật nhưng **chờ** tới khi đóng hết tab (hành vi cũ), rồi xoá mọi cache khác. Trang vẫn lấy từ mạng trước nên người dùng tải lại là chạy đúng release; không cần kill switch.

Kiểm sau deploy: `sw.js` mang đúng script entry mà `index.html` đang nạp (in `1`), và trong trình duyệt DevTools → Application → Service workers không còn worker `waiting` sau một lần tải trang:

```bash
E=$(curl -s https://chat.hoandat.com/ | grep -o 'src="/assets/index-[^"]*\.js"' | cut -d'"' -f2)
echo "$E"; curl -s https://chat.hoandat.com/sw.js | grep -c "entry:.$E"
```

## Service worker: kill switch

Khi một worker lỗi đã tới trình duyệt (trang trắng, file cũ, không thoát được), thay `/sw.js` bằng bản tự gỡ [`infra/chat/sw-kill-switch.js`](../infra/chat/sw-kill-switch.js): worker này cài ngay (`skipWaiting`), xoá mọi cache `app-shell-*`, tự `unregister`, không có `fetch` handler nên request đi thẳng ra mạng. Tab đang mở không bị tải lại; từ lần tải sau chạy không có worker. Trình duyệt chỉ nhận khi kiểm tra cập nhật, tức lần tải trang online kế tiếp của từng người (`/sw.js` là `no-cache`).

1. Bật (root, không cần reload nginx, giữ qua các lần deploy):
   ```bash
   install -d -m 755 /opt/chat/sw-override
   install -m 644 /opt/chat/infra/sw-kill-switch.js /opt/chat/sw-override/sw.js
   curl -sI https://chat.hoandat.com/sw.js | grep -i -e '^HTTP' -e content-type -e cache-control   # 200, javascript, no-cache
   curl -s https://chat.hoandat.com/sw.js | head -3                                                   # dòng đầu "Kill switch for the web app's service worker"
   ```
   `location = /sw.js` lấy `/opt/chat/sw-override/sw.js` trước `current/web/sw.js`. Release mà conf nginx không có location này: khi đang chạy release như vậy, chép thẳng vào release đó (`install -m 644 /opt/chat/infra/sw-kill-switch.js /opt/chat/current/web/sw.js`; mất ở lần deploy sau).
2. Tắt (khi build đã sửa worker được deploy): `rm /opt/chat/sw-override/sw.js`. Lần tải trang sau, app đăng ký lại worker của release hiện tại. Trong lúc kill switch còn đó, mỗi lần tải trang app đăng ký lại `/sw.js` và kill switch lại tự gỡ: vô hại.

## Quyền của AI trong phiên chat (tunelo 3.75.0 trở lên)

Quyền do máy của chủ giữ và áp dụng ([ADR 0038](adr/0038-chat-assistant-access.md)); server chỉ lưu cài đặt thẻ và lời dặn của từng chat (migration `0091`), không có biến môi trường, bảng hay đường dẫn mới cho phần quyền.

- **Thứ tự phát hành:** server và web Chat (web đặt ngưỡng `AGENT_CHAT_ACCESS` ở `apps/web/src/machines/agent-version.ts`) → phát hành tunelo → ghim script cài và deploy lại. Web chỉ nhắc cập nhật máy cũ sau khi bản tunelo mới đã có; server nhận cả web cũ.
- **Bản tunelo đầu tiên giữ quyền chat là 3.75.0.** Máy dưới bản này vẫn chạy panel theo chế độ quyền của máy: chỉ báo cập nhật, chưa chặn.
- **Kiểm sau phát hành:** trong Cài đặt › Trợ lý AI chọn máy, đặt «Chỉ đọc» và hỏi panel một việc cần chạy lệnh (phải bị từ chối); đặt «Hỏi trước» và hỏi lại (phải hiện thẻ duyệt trên thiết bị); Thông tin chat › «Repo gắn với chat này» liệt kê dự án của máy.
- **Rollback:** lùi tunelo về bản trước **bỏ** các giới hạn mới, nên ưu tiên sửa tiến. Cột và bảng server chỉ thêm, web cũ bỏ qua chúng.
- **Quyền riêng từng chat cần tunelo 3.89.0** (`AGENT_CHAT_ACCESS_CHAT`); máy cũ hơn hiện lời nhắc cập nhật trong Thông tin chat › Trợ lý AI. Kiểm: đặt «Chỉ chat» cho một chat, nhãn quyền trên panel của chat đó đổi theo, chat khác giữ quyền máy; Cài đặt › Trợ lý AI liệt kê chat có quyền riêng.
- **Sandbox macOS cho «Không hỏi» từ tunelo 3.90.0** (`chat-access/chat-fence.ts`): Mac có `/usr/bin/sandbox-exec` báo `sandboxAvailable`, nên web mới cho chọn «Không hỏi» với Toàn máy. Kiểm: đặt Toàn máy + Không hỏi, hỏi panel chạy `ls ~/.ssh` (phải báo `Operation not permitted`) và một lệnh thường (phải chạy, không hỏi).
- **Chưa có:** hàng rào hệ thống trên Windows/Linux.

## Rollback

- Media: release trước R3 bỏ qua các bảng media; file trong `/opt/chat/media` giữ nguyên. Tắt media mà không rollback: xoá `MEDIA_PUBLIC_URL` khỏi `/opt/chat/.env` rồi reload (tin có media vẫn hiển thị thumb trong tin, nhưng không tải được bản đầy đủ).
- Mã người trong chữ AI viết ([ADR 0034](adr/0034-name-marks.md)): release thấp nhất đọc được mã là commit `8c73b6f1` (release `20261130-155257-8c73b6f1a03c`; server chỉ giữ 5 release, nên release này có thể đã bị dọn). **Khi `nameMarksEnabled` đã từng bật trên prod, không quay về bản cũ hơn commit này**, kể cả sau khi tắt lại: dữ liệu vẫn có mã và bản cũ sẽ hiện mã thô. Nếu phần bật mã lỗi, đưa hằng số về `false` trên `main` rồi deploy; không revert phần đọc mã. Khi restore một bản sao lưu có thể chứa mã, cũng chỉ chạy binary từ commit này trở lên.
- Code: `bash /opt/chat/infra/switch-release.sh <release-id>` (danh sách: `ls /opt/chat/releases`). Script (và bước tự trở lại release trước của `activate-release.sh`) chỉ cài conf nginx từ release mà cả cây thuộc `root:root`, không ai khác ghi được, không link hay bit setuid/setgid ([`root-only-tree.sh`](../infra/chat/root-only-tree.sh)); release không đạt thì từ chối và dừng để admin xử lý. Không đảo ngược dữ liệu. Về release trước migration `0037_account_devices.sql`: binary cũ luôn tạo dòng máy mới khi `RegisterMachine`, nên một máy 2.x chạy `tunelo login` lại trong lúc dòng cũ cùng khoá máy còn sống gặp lỗi 500 (chỉ một dòng sống mỗi khoá máy); xoá máy cũ trên web rồi đăng nhập lại. Về release không có `sw.js` (trước bản mở app khi offline) thì đặt kill switch ngay sau đó ([Service worker: kill switch](#service-worker-kill-switch)).
- Dữ liệu: dừng `chat-api`, `pg_restore --clean --if-exists` từ bản trong `/opt/chat/backups` với kết nối từ `pg-env.sh`, **tăng `server_epoch`** (`UPDATE server_meta SET server_epoch = server_epoch + 1;` qua [`psql.sh`](../infra/chat/psql.sh)), rồi chạy lại. Bản restore làm `pts`/`seq` lùi về lúc backup; epoch mới báo cho client rằng vị trí đồng bộ của nó không còn đúng, để client tự đồng bộ lại thay vì bỏ sót tin (ADR 0002). Process đang chạy đọc lại epoch mỗi 30 giây và yêu cầu mọi socket kết nối lại.

## Nhật ký riêng tư của KB

Chỉ chạy khi `KB_ENABLED=true` (ADR 0035). Mã ở `server/internal/kb/privacy_log.go`, `replay.go`, `restore.go`. Nhật ký chỉ nằm trên server, không có bản ngoài server. Thư mục `/var/lib/chat-kb/privacy-log`, khoá công khai `/var/lib/chat-kb/privacy-log-recipient.asc`; env KB đặt trong `/opt/chat/.env` từ 02/12/2026 (bản trước đó: `/root/chat.env.bak-20261202-kb`), tệp trạng thái `/var/lib/chat-kb/switch.json` (user `chat`).

```text
server: mỗi thao tác lấy bớt quyền ──► khung mới trong KB_PRIVACY_LOG_DIR (fsync trước khi báo thành công)
```

- **Ghi gì:** bỏ vào thùng rác (kèm thời điểm), xoá vĩnh viễn, chuyển bài hoặc bộ sưu tập vào chỗ ẩn với AI (sự kiện về bộ sưu tập người dùng tạo trước ADR 0044 vẫn phát lại được: bài từng nằm trong bộ đó được tìm qua `kb.documents.former_collections`), sửa hay khôi phục phiên bản của bài đang chia sẻ, xoá tài khoản, hoàn tác một lần ghi trí nhớ (bỏ điều vừa nhớ, hoặc chủ đề vừa tạo vào thùng rác), quên toàn bộ trí nhớ, tạm dừng trí nhớ và tắt chủ đề nhạy cảm. Chỉ id, loại và thời điểm; không nội dung. Thao tác nào không ghi đều có lý do trong `TestEveryMethodIsClassified`; thêm hàm mới vào `kb.Service` mà chưa phân loại thì test trượt. Thu hồi link, gỡ công khai, ẩn với AI và ẩn theo chat chưa có lệnh trong package; phase sau thêm lệnh nào thì thêm loại sự kiện đó.
- **Khung:** số thứ tự, hash khung trước, hash của chính nó, mốc `base` (sự kiện cuối DB đã commit). Thân sự kiện mã hoá bằng gpg cho khoá công khai `KB_PRIVACY_LOG_RECIPIENT`, đệm đủ 512 byte. Khoá công khai ở `/var/lib/chat-kb/privacy-log-recipient.asc`; khoá bí mật ở iCloud `ENV production/chat-next/offsite-backup-secret-key.asc` (tên cũ, giữ nguyên), chỉ dùng khi khôi phục. `public.kb_anchor` và `kb.log_mark` giữ khung cuối DB đã có, cập nhật trong cùng transaction với thao tác.
- **Ghi lỗi thì thao tác lỗi:** không ghi bền được (ổ đầy, `fsync` lỗi, gpg lỗi) thì transaction quay lui và người dùng nhận lỗi. Sau một lần `fsync` lỗi, mọi thao tác cần ghi nhật ký bị từ chối tới khi khởi động lại process.
- **KB tự đóng:** hai mốc khác nhau (vừa khôi phục riêng schema `kb`), DB cũ hơn khung cuối nhật ký đã xác nhận (vừa khôi phục cả DB), hoặc nhật ký hỏng hay thiếu khung DB cần: mọi lần ghi bị từ chối, chỉ chủ tài liệu đọc được bài của mình. Process vẫn chạy, log `knowledge base closed`.
- **Env (bắt buộc khi `KB_ENABLED`, cùng `KB_STATE_FILE`):** `KB_PRIVACY_LOG_DIR` (đường dẫn tuyệt đối, ngoài thư mục release, media và bản khôi phục DB; user `chat` ghi được, root đọc được) và `KB_PRIVACY_LOG_RECIPIENT`. Server cần lệnh `gpg`. Tuỳ chọn `KB_PRIVACY_LOG_KEEP_DAYS` (mặc định 90): dưới 14 (hạn giữ bản dump DB trên server) thì server không khởi động.
- **Tự xoá phần cũ:** mỗi ngày một lần (cùng lượt dọn thùng rác, chạy cả khi KB chưa ở trạng thái `chat`), xoá các tệp đoạn cũ nhất khi đủ cả ba điều: một tệp đoạn sau nó, ghi lần cuối trước thời hạn giữ, đã xác nhận một sự kiện mới hơn (mọi bản dump trong thời hạn đều đã có sự kiện đó, nên áp dụng nhật ký bắt đầu sau đoạn này); mọi khung của nó đứng trước khung mà hai mốc trong DB đang chỉ; không phải tệp cuối. Hai mốc khác nhau (đang chờ áp dụng nhật ký) hoặc nhật ký hỏng thì không xoá gì. Trước khi xoá, server ghi bền tệp `head` (số và hash của khung cuối đã xoá) để phần còn lại vẫn được kiểm như một chuỗi; `kb-restore` cất cả `head` khi bắt đầu chuỗi mới. Bản dump cũ hơn thời hạn giữ không áp dụng được nhật ký nữa: khôi phục nó sẽ làm mọi thứ thành riêng tư như khi thiếu đoạn. Log `knowledge base privacy log trimmed` báo số tệp đã xoá.
- **Phần chưa bảo vệ được:** khôi phục **cả DB** cùng lúc nhật ký trên server mất đoạn cuối thì không phát hiện được (không có mốc ngoài server).

### Khôi phục riêng KB (phải hỏi trước)

Chỉ đụng schema `kb`, tệp `kb/` và hàng chờ xoá object; không đụng tin nhắn. Cần dump của DB `chat` (một bản trong `/opt/chat/backups`) và thư mục object và khoá bí mật của nhật ký trong một GnuPG home tạm, xoá ngay sau khi xong.

```bash
server -role kb-restore -env-file <env> -dump <chat.dump> -objects <thư mục object> -gnupg-home <home tạm> \
  [-min-seq <seq> -min-hash <hash>] [-pg-bin <bin PostgreSQL 16>]
```

- Lệnh bật `hold` trước (chia sẻ và AI tắt), đổi tên schema hiện tại thành `kb_void_<giây>` (giữ 30 ngày để cứu, xoá tài khoản vẫn dọn phần của tài khoản đó), nạp schema `kb` của dump trong một transaction, bỏ dòng của tài khoản không còn, chạy migration KB, ghi lại tệp thiếu hoặc khác SHA-256, rồi áp dụng nhật ký từ mốc trong schema vừa nạp tới cuối.
- `-min-seq`, `-min-hash`: mốc tối thiểu nếu biết từ nơi khác (không có bản ngoài server nên thường bỏ trống). Nhật ký trên server kết thúc trước mốc đó là mất đoạn cuối.
- Thiếu đoạn hoặc hỏng: thu hồi mọi link, gỡ công khai, ẩn mọi bài và bộ sưu tập với AI, xoá dữ liệu của tài khoản đã xoá (biết được từ `users` hiện tại), cất các tệp nhật ký cũ vào `damaged-<thời điểm>/` và bắt đầu chuỗi mới.
- Mất khoá (`-key-lost` thay cho `-gnupg-home`): làm mọi thứ thành riêng tư như trên và **giữ KB đóng**. Khoá sai, sự kiện loại lạ (bản server mới hơn ghi): không đổi gì, KB đóng.
- Lệnh luôn để `hold` bật. Báo cáo có `"Open": true` thì kiểm rồi mới mở: `server -role kb-switch -env-file <env> -hold false`. Báo cáo `Open: false` thì mở `hold` cũng không mở được KB.

Khôi phục **cả DB**: sau đó chạy `server -role kb-restore -replay-only -gnupg-home <home tạm>`. Thiếu đoạn cuối thì KB đóng vì không biết tài khoản nào đã xoá; không có mốc ngoài server thì đoạn cuối bị mất không phát hiện được.

`server -role kb-switch` đổi trạng thái (`-state`), cờ `hold` (`-hold true|false`) hoặc chỉ đồng bộ mốc trong DB theo tệp (`-sync`).

## Trang chia sẻ KB

Mã ở `server/internal/kb/share` (trang) và `server/internal/kb/share/render` (Markdown thành HTML: kiểm hình dạng văn bản, goldmark không
HTML thô, renderer theo danh sách cho phép, bluemonday). Chủ tài liệu công khai, gỡ công khai, tạo và thu hồi link bí mật bằng RPC
`GetKbShare`, `SetKbPublication`, `CreateKbShareLink`, `RevokeKbShareLink`; gỡ công khai và thu hồi được ghi vào nhật ký riêng tư.

- **Env (tuỳ chọn, cần `KB_ENABLED`):** `KB_SHARE_ORIGIN=https://<host chia sẻ>`, khác host của Chat và media. Request có `Host` đúng
  host này chỉ tới trang chia sẻ: bỏ `Cookie` và `Authorization` trước mọi route, không có `/rpc`, `/ws`, `/mcp`, bot hay hook. Không
  đặt thì không có trang chia sẻ.
- **Route:** `/d/<uuid>` (bài công khai; `noindex` trừ khi chủ cho Google tìm), `/d/<uuid>/present` (slide tĩnh), `/l/<token>`
  (link bí mật: `no-store`, `noindex`, `<title>` chung để thẻ xem trước không lộ tiêu đề, giới hạn 30 lượt mở mỗi phút mỗi IP),
  `/robots.txt`, `/sitemap.xml` (chỉ bài được phép), `/healthz`, `/assets/share.css`. Trang cũ (`/`, `/search`, `/s/…`, `/spaces`…)
  trả 410; còn lại 404. Link sai, hết hạn, thu hồi hay bài đã riêng tư đều trả 404 giống nhau.
- **Header:** CSP `script-src 'none'`, `frame-ancestors 'none'`, chỉ style và ảnh cùng origin; `nosniff`, `Referrer-Policy: no-referrer`.
  Bài công khai cache 60 giây (`public, max-age=60`): gỡ công khai có thể còn thấy tối đa chừng ấy ở cache trung gian.
- **Tệp và ảnh:** trang có vé ký HMAC (khoá suy từ `SESSION_KEY`, sống 15 phút) cho `/f/<vé>` (tải về), `/p/<vé>` (PDF đã kiểm an
  toàn, xem tại chỗ) và `/i/<vé>` (ảnh của bài). Vé gắn bài, link bí mật (không phải token), phiên bản đang hiện và tệp; mỗi lần tải
  kiểm lại, nên gỡ công khai hay thu hồi link chặn lần tải kế tiếp ngay. Vé hết hạn trả 410 «hãy tải lại trang». Không thu hồi được
  bản đã tải. `/content-img/<tệp>` (địa chỉ ảnh cũ) chỉ mở khi có bài công khai dùng ảnh đó. Bài tệp hiện phần chữ đã trích (không
  có bình luận, ghi chú, sheet hay slide ẩn), tối đa 200.000 ký tự, và báo khi chỉ hiện một phần. Tải tệp và ảnh giới hạn
  300 lượt mỗi phút mỗi IP; ảnh địa chỉ cũ cache công khai 300 giây.
- **Người vận hành gỡ nội dung:** RPC `ModerationService.TakeDownKbShare` (chỉ người vận hành), nhận địa chỉ đã chia sẻ
  (`/d/<id>` hoặc `/l/<token>`) và lý do: bài thành riêng tư, mọi link bị thu hồi, ghi vào nhật ký riêng tư và bảng `kb.takedowns`.
  Địa chỉ không còn chia sẻ thì trả không tìm thấy: không chạm được bài riêng tư. Khôi phục DB từ bản trước lần gỡ vẫn giữ bài
  ở trạng thái đã gỡ (nhờ nhật ký riêng tư) nhưng mất dòng `kb.takedowns` của lần gỡ đó. Chủ bài được trợ lý nhắn riêng (theo ngôn ngữ của app) rằng bài bị gỡ, kèm lý do; trợ lý tắt hoặc
  bị chặn thì không gửi được, việc gỡ vẫn giữ (`owner_notified` báo lại cho người vận hành).
- **Nginx:** [`kb.hoandat.com.conf`](../infra/chat/nginx/kb.hoandat.com.conf) proxy mọi route tới app với `Host` đúng, `X-Real-IP` là IP
  khách sau Cloudflare (`set_real_ip_from` dải Cloudflare, `CF-Connecting-IP`; giới hạn lượt mở tính theo IP), bỏ `Cookie` và
  `Authorization`, giấu `Set-Cookie`, chỉ thêm HSTS (header trang do app đặt). Access log (format `chat_kb_share`) ghi `/f/`, `/p/`,
  `/i/`, `/l/` thành `/<tiền tố>/[redacted]`, không query; error log tắt ở các đường dẫn đó; cổng 80 chỉ chuyển hướng, không log.
  `activate-release.sh` chỉ cài conf này khi `KB_SHARE_ORIGIN` trong `/opt/chat/.env` là đúng host đó, rồi kiểm `/healthz` và
  `/l/<giả>` trả 404 cả trực tiếp lẫn qua nginx. Đặt biến này **là chuyển host sang Chat** ở lần kích hoạt kế tiếp (thay conf cùng tên
  của `kb-next`; kích hoạt lỗi thì trả lại conf cũ), nên chỉ làm ở phase 8. Bỏ biến sau đó không gỡ conf, phải gỡ tay.
- **KB cũ đã gỡ (03/12/2026):** `kb-server`, Meilisearch của KB, DB `kb`, tệp và bí mật của nó đã xoá khỏi server; host này không còn
  chuyển gì tới KB cũ. `/mcp` và `/.well-known/oauth-protected-resource(/mcp)` cũ vẫn trả 410 JSON `{"error":"moved"}` để bản tunelo
  cũ báo cập nhật. Client `kb-web` trên IdP đã tắt.
- **Trình xem Office** (`server/internal/kb/share/viewer.go`, **bật từ 03/12/2026**): `KB_OFFICE_VIEWER_ORIGIN=https://kb-view.hoandat.io.vn`
  (cần `KB_SHARE_ORIGIN`, host khác Chat và trang chia sẻ; tên miền đăng ký riêng). Bật thì trang bài có tệp Word, Excel, PowerPoint
  thêm link «Xem tệp» tới `/v/<vé>` (trên host chia sẻ, vé 15 phút): trang không script, CSP `frame-src <host xem>/o/`, nút tải và
  một khung `sandbox="allow-scripts"`. Host xem chỉ có `/o/<vé>` (khung chạy Silurus, origin `null`, CSP riêng từng vé chỉ cho
  `connect-src` tới đúng tệp của vé và `/a/`), `/f/<vé>` (tệp đã viết lại chỉ phần hiện thấy, CORS `*` không credentials, `no-store`,
  không bao giờ chuyển hướng), `/a/<tệp>` (mã công khai của `viewer/dist`, nhúng vào binary) và `/healthz`. Vé khung và vé tệp sống
  60 giây; mỗi lần mở kiểm lại quyền chia sẻ. Tắt (bỏ biến) thì không còn link «Xem tệp», `/v/` trả 404, nút tải vẫn chạy.
  Bản build `viewer/dist` được commit; CI (`office-viewer`) build lại phải giống từng byte, rồi chạy `viewer/test/attack.mjs` trên
  Chromium và WebKit với chính trang chia sẻ và host xem (`viewerattack`): trình xem vẽ được Word và Excel, script độc hại trong
  khung không đọc được gì của origin khác, không gửi được request nào ra ngoài, không chuyển được trang. Conf
  [`kb-view.hoandat.io.vn.conf`](../infra/chat/nginx/kb-view.hoandat.io.vn.conf) che `/o/`, `/f/` trong access log, tắt error log ở
  đó; `activate-release.sh` chỉ cài khi biến trỏ đúng host, rồi kiểm `/healthz` và `/o/<giả>` trả 403. Cloudflare: bản ghi A
  `kb-view` (proxy), Configuration Rule riêng host này tắt Web Analytics, Zaraz, email obfuscation, Rocket Loader, Server-side
  Excludes, Fonts; NEL và Browser Cache TTL (theo header origin) đặt cho cả zone `hoandat.io.vn`, vốn chỉ trả 410 cho tên khác. Đổi conf
  hay `activate-release.sh` thì phải deploy root như mọi thay đổi `infra/chat/`. Chủ sở hữu chỉ yêu cầu đạt trên máy tính.

## Chặn host lạ

[`chat-default-server.conf`](../infra/chat/nginx/chat-default-server.conf) là server mặc định của cả máy (cổng 80 và 443, IPv4 và
IPv6). Trước đó host lạ rơi vào site nạp đầu tiên (IdP). Ở 443, `Host` không khớp site nào thì đóng kết nối không trả lời (444).
Ở 80, host lạ được chuyển sang https cùng host như mặc định cũ (không phục vụ gì): hai site của app khác
không có server cổng 80 và dựa vào bước này (lần cài đầu trả 444 ở cổng 80 làm `http://` của hai site đó thành 520 qua
Cloudflare, đã sửa cùng ngày). TLS
giữ như cũ: server này mang chứng chỉ dùng chung của máy (`/etc/pki/nginx/server.crt`, chứng chỉ mặc định cũ), vì có site nghe
443 mà không có chứng chỉ riêng (site của app khác) và mượn chứng chỉ của server mặc định; `ssl_reject_handshake` sẽ làm
hỏng site đó và `nginx -t` lỗi (thấy khi deploy 03/12/2026, bản kích hoạt tự trả lại). `activate-release.sh` cài nó mỗi lần kích hoạt (sao lưu
`.prev`, `nginx -t` lỗi thì trả lại) và chỉ cảnh báo nếu host lạ vẫn được trả lời. Request bị chặn ghi vào
`/var/log/nginx/default-server.access.log` kèm `Host` (không đường dẫn): site nào lỡ dựa vào cách rơi cũ sẽ hiện ở đây. Không conf
nào khác trên máy được dùng `default_server` ở hai cổng này. Gỡ: xoá `/etc/nginx/conf.d/chat-default-server.conf`, `nginx -t`,
`systemctl reload nginx`, và bỏ file khỏi `infra/chat/nginx/` (không thì lần kích hoạt sau cài lại).

Mọi lần `activate-release.sh` gọi thẳng app (`127.0.0.1:4600`) đều gửi `Host` của Chat, và `/healthz` của nginx chuyển `Host`: app
định tuyến theo `Host`.

**Lớp thứ hai trong app (`onlyHost`, chỉ khi `CHAT_ENV=production`):** request có `Host` không phải host của Chat (`CHAT_PUBLIC_URL`), host
media hay host chia sẻ nhận **421** (`Cache-Control: no-store`, không chạm route nào của app), dù có `X-Forwarded-Host` hay không. Ngoại
lệ: `GET`/`HEAD /healthz` trả lời với mọi `Host` (nội dung đúng bằng `/healthz` công khai), nên lệnh `curl` thẳng vào
`127.0.0.1:4600/healthz` của script và probe vẫn chạy. Mọi lệnh khác gọi thẳng app phải gửi `-H 'Host: <host của Chat>'`. Cổng port
khác (`chat.example:8443`) cũng bị từ chối; `:443` và dấu chấm cuối thì được coi là cùng host.

## Nhập KB cũ vào Chat (phải hỏi trước)

Chuyển dữ liệu của `kb-next` (DB `kb`, thư mục tệp, ảnh `/content-img/` của bản web) vào schema `kb` một lần, bằng `kbimport`
(`server/cmd/kbimport`). Nhập vào prod là ghi dữ liệu tay: chỉ làm khi chủ sở hữu đồng ý ngay ở bước đó. Workflow deploy hiện chưa
đóng gói `kbimport`: build tay `CGO_ENABLED=0 GOOS=linux GOARCH=amd64` từ đúng commit đang chạy, chép vào `/var/lib/chat-kb/import/`.
Chạy `kb-switch` và `kbimport` bằng user `chat` (`runuser -u chat -- …`) để tệp trạng thái và object đúng chủ. User `chat` không đọc được
`/var/lib/kb/files`: chép tệp và `content-img` vào thư mục nhập, xoá sau khi xong. Role `kb` chỉ vào được qua `127.0.0.1` (`pg_hba`),
nên URL nguồn là URL của `kb` thêm `default_transaction_read_only=on`.

**Đã nhập lên prod 02/12/2026:** bản chụp `01f56339…ca5e`, 335 bài, `verify` đạt (12 bảng, 44/44 object), Chat ở `chat-read`, `kb-next` ở
`KB_WRITE_MODE=frozen`. Sao lưu trước khi nhập: `chat-20261202-005941.dump`, `kb-20261202-080000`. Báo cáo ở `/var/lib/chat-kb/import/`.

- **Nguồn chỉ đọc:** URL của DB nguồn đặt trong biến `KB_IMPORT_SOURCE_URL` (không bao giờ ở cờ dòng lệnh), dùng role chỉ đọc;
  lệnh đọc trong một transaction `REPEATABLE READ READ ONLY`. Cấu hình Chat lấy từ env như `server` (`-env-file`, cần `KB_ENABLED=true`).
- **Bản chụp:** `dry-run` in ID bản chụp (SHA-256 của mọi dòng được nhập, SHA-256 từng tệp và ảnh). `import` chỉ chạy với đúng ID
  đó (`-snapshot`): nguồn đổi một byte thì dừng.
- **Chỉ ở `frozen`, chỉ vào schema trống:** `import` từ chối khi trạng thái khác `frozen` hoặc đang `hold`, khi schema `kb` đã có
  bất kỳ dòng nào. Tệp ghi dòng `pending` trước, rồi object, rồi mọi thứ khác trong một transaction; hỏng giữa chừng thì dòng
  `pending` và lần chạy bị xoá, object vào hàng chờ xoá.
- **Tài khoản:** khớp theo `sub`. Ngoại lệ duy nhất là `system:hoc-cloud` với đúng 33 bài đã đăng, không ẩn: bài về chủ sở hữu
  (`-owner-sub`), không ghi tên tác giả cũ. Mọi trường hợp khác (tài khoản lạ, khác số bài) dừng với mã thoát `3`.
- **Quy tắc:** Space cá nhân → `personal`, Space công khai → `library`. Chỉ bộ «Trí nhớ» được nhập thành bộ sưu tập; tên Space công
  khai và tên bộ sưu tập khác thành thẻ của bài (bộ gần nhất trước, tối đa 32 thẻ; ADR 0044). Bài đã đăng, không ẩn → công khai và cho Google tìm; còn lại không công khai, kể cả bài đã đăng mà bị ẩn hoặc nằm trong
  Space ẩn. Link chia sẻ còn hạn mà sau khi chuyển mở được nhiều hơn trước thì bị thu hồi. Lối đi thành ghi chú. Ngoại lệ chỉ theo
  danh sách chủ sở hữu duyệt: `-keep-public <tệp>` (ID bài), `-keep-links <tệp>` (ID link), mỗi dòng một ID. ID không đúng loại
  thì dừng.
- **Ảnh:** mỗi bài một bản của mỗi ảnh nó dùng (cả phiên bản cũ). Bản mới nhất dùng ảnh thiếu, hoặc ảnh ở site khác, thì dừng.
  `-image-sums <tệp>` là danh sách `sha256sum` của `content-img` lấy trên prod; có thì từng ảnh phải khớp.
- **Không gọi AI.** Chỉ mục tìm kiếm ghi ngay trong transaction nhập; chữ của tệp vào hàng đợi trích chữ. Hàng đợi này chỉ chạy
  khi KB ở `chat`, nên trước đó tìm kiếm chưa thấy chữ trong tệp.

```bash
export KB_IMPORT_SOURCE_URL=...   # role chỉ đọc của DB kb
F="-owner-sub <sub> -files /var/lib/kb/files -images <content-img của commit đang chạy>"
kbimport dry-run -env-file <env> $F -image-sums <tệp> -report dry.json -review review.json
kbimport import  -env-file <env> $F -image-sums <tệp> -snapshot <ID trong dry.json> -report import.json
kbimport verify  -env-file <env> -files /var/lib/kb/files -images <content-img> -report verify.json
server -role kb-switch -env-file <env> -state chat-read
```

1. Khoá ghi ở KB cũ (`KB_WRITE_MODE=frozen` của `kb-next`, thu quyền ghi theo bảng), chờ việc đang chạy, rồi
   `server -role kb-switch -state frozen` (từ `legacy`).
2. `dry-run`. Báo cáo (`-report`) chỉ có số đếm và hash; `-review` (quyền 0600) có tiêu đề bài bị đổi sang không công khai, link bị
   thu hồi, quan hệ giữa bài, câu hỏi Copilot và bước của lối đi (không chuyển). Không để `-review` trong repo nào. Chủ sở hữu duyệt.
3. `import -snapshot <ID>`, rồi `verify`. `verify` so từng bảng (số dòng, UUID, chủ, nhóm, trạng thái, phiên bản, hash nội dung, tệp,
   liên kết, link chia sẻ) với bản chụp đọc lại từ nguồn, đọc lại SHA-256 từng object, kiểm chỉ mục và hàng đợi. Một sai lệch là
   thoát `1`. Đạt ở `frozen` thì lần nhập được đánh dấu đã kiểm.
4. `kb-switch -state chat-read` chỉ nhận lần nhập đã xong và đã kiểm.

**Quay lại KB cũ** (`kb-switch -state legacy` từ `frozen` hoặc `chat-read`): lần nhập thành `void` trước khi tệp trạng thái đổi.
Bản `void` không bao giờ được phục vụ (`chat-read` từ chối), không nhập chồng hay kiểm tiếp được. Lần sau: khoá ghi ở KB cũ, `frozen`,
`kbimport set-aside` (đổi tên schema thành `kb_void_<giây unix>`, tạo schema sạch; chỉ ở `legacy` hoặc `frozen`), rồi lại từ bước 2.
Schema cất đi không bị xoá ở bước này; việc dọn hằng ngày xoá nó sau `VoidRetentionDays` (30 ngày), và xoá tài khoản xoá cả dữ liệu
trong đó.

Mã thoát: `0` đạt, `1` lỗi hoặc kiểm không đạt, `2` sai cách gọi, `3` dừng để chủ sở hữu quyết định.

## Dữ liệu đồng bộ

- Nhật ký update theo người dùng (`user_updates`), theo chat lớn (`chat_updates`) và `outbox` chia partition theo ngày UTC. `chat-api` tạo trước partition cho 30 ngày tới khi khởi động và mỗi giờ (hàm SQL `chat_create_day_partitions`, transaction riêng, `lock_timeout` 5 giây) và log `Warn` `log partitions cover fewer days ahead than expected` khi còn dưới 7 ngày phía trước: thấy dòng này là phải xử lý trước khi ghi tin bị lỗi. Partition cũ hơn 30 ngày được tách bằng `DETACH PARTITION … CONCURRENTLY` rồi `DROP TABLE`, mỗi câu một transaction (không giữ khoá chặn ghi trên bảng cha). Nếu `chat-api` dừng quá 30 ngày thì phải chạy `SELECT chat_create_day_partitions(30);` (qua `psql.sh`) trước khi ghi tin.
- Rollback code về release **trước migration 0003** (trước R1) chỉ an toàn dưới 30 ngày: binary cũ không tạo partition, nên khi hết partition đã tạo trước thì mọi lần ghi `outbox` lỗi, kể cả trigger thu hồi phiên (đăng xuất, thu hồi phiên sẽ lỗi). Nếu phải ở lại bản đó lâu hơn, chạy `SELECT chat_create_day_partitions(30);` hằng ngày (cron) cho tới khi lên lại. Release từ 0003 trở đi dùng được trên schema 0004 (expand-only; binary R1 vẫn gọi `chat_ensure_day_partitions`, hàm này được giữ nguyên).
- Mỗi giờ: xoá `send_dedupe` cũ hơn 7 ngày, cache xem trước link cũ hơn 7 ngày, `jti` logout đã hết hạn.
- Số worker Snowflake (khoá tin nội bộ) được thuê trong bảng `snowflake_workers` (gia hạn mỗi 15 giây, hết hạn sau 60 giây), nên hai process không bao giờ cấp trùng khoá.
