# tunelo

Tiến trình máy của hệ sinh thái hoandat: tunnel tới `localhost` (CLI Tunelo), AI Agent trong Chat (chat với AI cài trên máy từ
thiết bị khác, mã hoá đầu-cuối: Claude Code hoặc Antigravity), Localman gọi `localhost` của máy, MCP `tunelo` cho Claude Code. Thiết kế:
[ADR 0013](../../docs/adr/0013-remote-machines.md), [ADR 0014](../../docs/adr/0014-tunelo-machine-agent.md).

Chạy trên macOS (arm64, x64), Windows x64 và Linux x64, arm64 (glibc, có systemd; từ 2.2.0). Một file chạy do Bun build, ký minisign, phát hành ở GitHub Releases của repo này
(tag `tunelo-v<version>`) dưới dạng file nén mỗi nền tảng ([`scripts/package-release.sh`](scripts/package-release.sh)). Không có gói npm. Từ 2.0.3, bản macOS còn được ký Developer ID (team `AM5C55N339`, identifier
`com.hoandat.tunelo`, hardened runtime) và notarize trong `agent-release.yml`.

## Cài

AI Agent › Máy › Thêm máy trong Chat hiện một lệnh cố định, không tham số, theo hệ điều hành của trình duyệt (bốn tab):

```sh
# macOS và Linux (x86_64/amd64, aarch64/arm64)
curl -fsSL https://chat.hoandat.com/agent/install.sh | sh
```

```powershell
# Windows PowerShell
irm https://chat.hoandat.com/agent/install.ps1 | iex
```

```bat
:: Windows cmd
powershell -NoProfile -c "irm https://chat.hoandat.com/agent/install.ps1 | iex"
```

Script tải file nén của bản đã ghim (`tunelo-<os>-<arch>.tar.gz`, Windows `tunelo-windows-x64.zip`), kiểm SHA-256, và kiểm chữ
ký minisign của file nén và của từng file trong đó nếu máy có `minisign`. Rồi nó cài `tunelo` và `tunelo-term-host` (tiến trình
Rust giữ terminal, [đặc tả](../../docs/terminal-wire.md)) và chạy `tunelo login`: trình duyệt mở trang đồng ý của auth-next, bấm
"Đồng ý" là máy đăng nhập, chạy nền, tự vào danh sách máy (và liên kết Localman), trang "Thêm máy" tự chuyển "đã kết nối". Trang
đồng ý chỉ nhận mã điền sẵn khi trình duyệt cùng IP với máy; cài qua SSH hay máy không có trình duyệt thì mở link in trong terminal
ở thiết bị khác và gõ mã đang hiện. Thông báo theo ngôn ngữ của hệ điều hành. Chạy lại lệnh cài là cách cập nhật khi `tunelo update`
không dùng được.

File chạy nằm ở `~/.local/bin/tunelo` (macOS, Linux) hoặc `%LOCALAPPDATA%\tunelo\tunelo.exe` (Windows). Thư mục cấu hình là
`~/.config/tunelo` trên macOS và Linux (hoặc `$XDG_CONFIG_HOME/tunelo` khi có biến này), `%APPDATA%\tunelo` trên Windows; biến
`TUNELO_HOME` đổi được ([`config.ts`](src/config.ts)). Script ghi PATH vào `~/.zprofile` (và `~/.bash_profile` nếu có) trên macOS,
vào `~/.profile`, `~/.bashrc` (nếu có) và `~/.zshrc` (nếu shell là zsh) trên Linux; Windows thêm `%LOCALAPPDATA%\tunelo` vào PATH
của người dùng. Alpine và bản musl khác bị từ chối.

Máy đã có bản term-host do `tunelo update` đặt trong `<thư mục cấu hình>/term-host/bin/current/` thì bản mới được đặt sẵn ở
`term-host/bin/next/`. Tunelo chuyển sang bản mới khi không còn terminal nào mở. Nếu mọi terminal đang mở đều là AI của một phiên
đã nghỉ ít nhất 10 phút, tunelo cũng chuyển ngay, rồi mở lại từng AI tiếp tục đúng cuộc trò chuyện cũ. Giấy phép các thư viện của nó:
[`docs/term-host-licenses.md`](../../docs/term-host-licenses.md).

Windows, tuỳ chọn: terminal nối thẳng cần UDP vào. Không có quy tắc tường lửa thì kết nối thử chiều ra trước, không được thì đi qua
relay (vẫn dùng được, chậm hơn); Windows có thể hiện hộp thoại tường lửa lần đầu. Muốn mở sẵn, chạy một lần trong PowerShell
**Run as administrator** của chính tài khoản cài tunelo (tài khoản quản trị khác thì ghi đường dẫn đầy đủ thay cho biến môi trường):

```powershell
foreach ($p in "$env:LOCALAPPDATA\tunelo\tunelo-term-host.exe", "$env:APPDATA\tunelo\term-host\bin\current\tunelo-term-host.exe") {
  netsh advfirewall firewall add rule name="tunelo terminal" dir=in action=allow protocol=UDP program="$p" enable=yes profile=private,public
}
# Gỡ: netsh advfirewall firewall delete rule name="tunelo terminal"
```

Binary Windows chưa ký mã (Authenticode), nên SmartScreen hay Defender có thể báo "nhà phát hành không xác định"; ký mã Windows
nằm ngoài phạm vi hiện tại.

## Lệnh

`tunelo --help` chỉ hiện hai nhóm ([`src/cli-help.ts`](src/cli-help.ts)); cờ và mô tả của từng lệnh: `tunelo <lệnh> --help`.

| Lệnh | Việc |
|---|---|
| `tunelo login` | Đăng nhập một lần cho tunnel, Chat và Localman, cài dịch vụ nền, đợi máy vào AI Agent rồi báo đã kết nối. Chạy lại khi đã kết nối thì chỉ kiểm |
| `tunelo logout` [`--force`] | Gỡ máy khỏi tài khoản (Chat, liên kết Localman), dừng dịch vụ nền, xoá đăng nhập; giữ binary và khoá máy, nên `login` lại giữ mục máy cũ. Mất mạng thì không đổi gì, trừ khi có `--force` |
| `tunelo status` [`--json`] | Phiên bản, tài khoản, lần gia hạn đăng nhập gần nhất (`account.renewedAt` trong `--json`, không bao giờ in token), trạng thái tunnel/Chat/Localman, dịch vụ nền, máy trong AI Agent, số thiết bị tin cậy, tunnel đang chạy; thoát 1 khi dịch vụ không chạy |
| `tunelo update` (`--check`, `--rollback`) | Cài bản ký mới nhất rồi khởi động lại (cũng làm được từ trang máy trong Chat). Tải file nén, kiểm SHA-256 và chữ ký minisign của file nén và của từng file trong đó rồi mới thay. `--rollback` đưa về bản mà lần `update` trước đã thay (kiểm lại chữ ký), terminal đang mở giữ nguyên |
| `tunelo uninstall` | `logout` (mất mạng thì cảnh báo và đi tiếp), rồi gỡ dịch vụ nền, thư mục cấu hình, mục Keychain, dòng PATH và binary (mục "Gỡ") |
| `tunelo logs` [`-n <số dòng>`] [`-f`] | Log của dịch vụ (`agent.log` trong thư mục cấu hình) |
| `tunelo http <cổng>…` / `tcp <cổng>` | Mở tunnel; inspector request ở `127.0.0.1:4040` |
| `tunelo kill <pid\|subdomain\|all>` | Đóng tunnel |
| `tunelo watch [đích]` | Xem request của tunnel |
| `tunelo config` (`--show`, `-s`, `-k`) | Cấu hình mặc định của tunnel |

Đăng nhập của máy (grant ở IdP) chết nếu 30 ngày không được làm mới, mà tunnel nối liền thì không xin token. Vì vậy dịch vụ nền
tự gia hạn khoảng mỗi 24 giờ (±2 giờ ngẫu nhiên; lúc khởi động, grant chưa gia hạn trong ngày được gia hạn sau vài phút), dưới
cùng khoá `session.lock` với mọi lần làm mới khác và bỏ qua khi tiến trình khác vừa gia hạn trong 20 giờ
([`src/identity/session-renewal.ts`](src/identity/session-renewal.ts)). Lỗi mạng thử lại sau 1 phút, nhân đôi tới 1 giờ. Grant đã
chết hoặc bị thu hồi thì ngừng, ghi log và tunnel hiện `sign-in`: chạy `tunelo login` (không tự đăng nhập lại).

Lệnh ẩn khỏi help nhưng vẫn chạy:

- Của dịch vụ: `start`, `stop` (bật, tắt bản chạy nền; nó tự chạy lúc đăng nhập máy), `run` (chạy trong terminal để gỡ lỗi; từ chối
  khi đã có bản chạy nền), `mcp` (server MCP stdio, xem ADR 0013), `mac-folder-access` (3.17.0, thay `disk-access`).
- Chỉ người ngồi trước máy được đổi, cố ý không có trên web để AI không tự bật: `trust [thư mục]` / `untrust` / `trusted` (thư mục
  được nạp cấu hình `.claude` của dự án; thư mục thường cũng bật được từ web, có ghi nhật ký), `config local-forward
  [on|off|block|unblock] [cổng…]` (cho Localman gửi request tới `localhost` của máy, mặc định bật), `config mcp-local-writes
  [on|off]` (cho client MCP ngoài phiên của tunelo dùng tool ghi, mặc định tắt; `on` chỉ chạy trong terminal thật và hỏi xác nhận
  gõ `yes`, chạy từ client AI, script hay pipe thì bị từ chối; `off` luôn chạy được), `config hanhtrinh [off|on]` (máy có
  xin và phục vụ Hành Trình không, `money` thêm thu nhập và lương; mặc định `off`; `on`, `money` chỉ chạy trong terminal thật và hỏi
  gõ `yes`, rồi `tunelo login` lại; hạ mức thì đăng nhập cũ giữ quyền rộng hơn tới `tunelo login --force`). Claude chạy các lệnh này luôn bị hỏi như lệnh
  nhạy cảm ([`src/safety/sensitive-paths.ts`](src/safety/sensitive-paths.ts)).
- Máy khác của cùng tài khoản (ADR 0048): `machines [--json]` liệt kê tên, hệ điều hành, user SSH, trực tuyến hay không và khoá có
  như lần trước không; `machines trust <máy>` nhận khoá mới của một máy vừa cài lại (chỉ chạy trong terminal thật, hỏi gõ `yes`,
  ghi nhật ký đồng ý `machine_key_trust`; Claude chạy nó luôn bị hỏi như lệnh nhạy cảm).
- SSH giữa các máy cùng tài khoản (ADR 0048), không cần Tailscale: ở máy đích chạy `config machine-ssh on` (mặc định tắt; chỉ chạy
  trong terminal thật và hỏi gõ `yes`; `off` chạy mọi lúc và đóng ngay mọi kết nối đang mở). Ở máy gọi chạy `ssh setup` một lần: thêm
  dòng `Include ~/.ssh/tunelo_config` lên đầu `~/.ssh/config`, tunelo tự viết lại `tunelo_config` khi danh sách máy đổi; `uninstall` gỡ
  cả hai. Sau đó `ssh <máy>.tunelo`, `scp`, `rsync`, `git` đi qua kênh E2E tới `127.0.0.1:22` của máy đích (`connect <máy> 22` là
  ProxyCommand, chỉ nhận cổng 22). Máy đích cần `sshd`; thiếu thì lỗi in cách bật (Windows: OpenSSH Server). Mỗi kết nối ghi nhật
  ký đồng ý `machine_ssh` (máy nguồn, đường đã đi `direct`/`relay`, số byte, thời lượng) và gửi push: lần đầu gửi ngay, sau đó gộp
  mỗi máy nguồn 10 phút một lần. Khi cả hai máy có tiến trình terminal đủ mới, byte do tiến trình đó chở: bắt đầu qua relay, chuyển
  sang đường thẳng WebRTC khi mở được (không đứt SSH), về relay khi đường thẳng mất; không thì dịch vụ tự chở qua relay.
- `term <máy>`: shell của máy khác cùng tài khoản ngay trong terminal này, không cần `sshd` (thường là Windows chưa bật OpenSSH
  Server; `connect` gặp máy không có `sshd` thì gợi ý lệnh này). Cùng công tắc `machine-ssh` ở máy đích, nhưng **không hỏi khoá SSH**:
  công tắc là cổng duy nhất. Chỉ shell ở thư mục home (không `scp`/`rsync`), đổi kích thước theo cửa sổ, thoát với mã của shell; đóng
  lệnh là treo máy shell. Nhật ký `machine_ssh` ghi `opened shell` / `closed shell` và gửi push như SSH.
- Tin giữa phiên AI của hai máy (ADR 0048): trong phiên tunelo mở, AI gọi `chat_list_remote_sessions(machine)` rồi
  `chat_send_to_session(machine, thread, text)` (tối đa 32 KB). Mỗi tin hỏi thẻ duyệt trên thiết bị ở máy gửi, ở mọi chế độ, trừ cặp phiên
  chủ đã cho "cả phiên"; phiên chat chỉ đọc không gửi được. Máy nhận giữ tin chờ trên đĩa (`session-messages.json`, tối đa 100 tin, bỏ sau
  24 giờ), gửi push không kèm nội dung, và thiết bị đang mở phiên đích thấy thẻ [Đưa vào phiên] / [Bỏ] với "chỉ tin này" hoặc "cả phiên".
  Tin đã duyệt mở một lượt mới khi phiên rảnh, bọc trong khối `<tunelo-message>` do tunelo ghi nguồn ("do AI … viết, không phải chủ").
  "Cả phiên" cho cặp phiên nói thẳng hai chiều tới khi một phiên kết thúc hoặc chủ thu hồi, mỗi cặp tối đa 30 tin một giờ rồi phải duyệt
  lại. Nút "Chuyển sang phiên…" trên web gửi thẳng một tin sang phiên của máy khác, coi như chủ đã duyệt. `config session-messages
  [on|off]` ở máy nhận (mặc định bật). Nhật ký `session_message` ghi gửi, nhận, duyệt, bỏ, hết hạn, không ghi nội dung.

Thiết bị (trình duyệt, app điện thoại) không ghép với máy: mọi thiết bị đã đăng nhập cùng tài khoản tự đăng ký khoá khi vào khu Máy,
và máy tin các khoá Chat liệt kê. Xem, thu hồi thiết bị: "Thiết bị của tài khoản" ở trang Quản lý máy trong Chat. Mô hình tin cậy,
đánh đổi và biện pháp bù: [ADR 0013](../../docs/adr/0013-remote-machines.md), mục "Tài khoản là gốc tin cậy". Nhật ký đồng ý, bí
mật đã lưu, trình duyệt của máy, tài khoản AI và số liệu sử dụng xem và quản lý trên trang máy trong Chat.

## Cập nhật

`tunelo update` đọc các release `tunelo-v*` của repo.

Có gì ở 3.105.0: kéo một thư mục từ Finder (hay trình quản lý tệp) thả vào terminal của phiên thì đường dẫn của thư mục được gõ vào
terminal. Trình duyệt không cho trang biết thư mục nằm ở đâu, chỉ cho tên và các mục bên trong, nên `FolderLocate` nhờ máy tìm:
Spotlight trên macOS, rồi duyệt thư mục home (sâu tối đa 5 tầng, bỏ thư mục ẩn, `node_modules`, `Library`). Máy chọn thư mục cùng
tên chứa đủ các mục thiết bị gửi, không mở thư mục nhạy cảm hay thư mục macOS chưa cho tunelo vào. Chỉ đúng khi thư mục nằm trên
chính máy của phiên; tunelo cũ hơn thì terminal báo cần cập nhật.

Có gì ở 3.5.1: mở lại một phiên bằng `claude --resume` (kể cả từ terminal của app) mà chưa gõ gì không còn hiện là đang chạy.
Claude chỉ ghi thêm vài dòng sổ sách (tệp đính kèm, chi phí, chế độ) lúc mở và lúc thoát; tunelo chỉ coi là đang chạy khi một
lượt thật ghi vào transcript trong phút vừa qua.

Có gì ở 3.5.0: mở terminal của một phiên dài thấy ngay màn hình mới nhất, không còn cảnh lịch sử tua từ cũ tới mới. `tunelo-term-host`
gửi trước bản dựng của phiên (khung `Preview`), terminal thật nhận đủ từng byte phía sau rồi mới hiện, nên không dòng nào bị cắt
(`docs/terminal-wire.md`, mục 4). Kéo thả tệp vào terminal của phiên: tệp lưu vào thư mục của phiên và đường dẫn được gõ vào
terminal (trước đây tệp vào ô chat đang bị ẩn và biến mất).

Có gì ở 3.4.0: mở một phiên dài ở AI Agent thấy ngay phần mới nhất. Máy gửi 200 mục cuối (kèm duyệt quyền, câu hỏi còn chờ và mốc
`/clear` gần nhất), phần cũ hơn gửi từng trang khi cuộn lên tới đỉnh (`ThreadSubscribe.tail`, `ThreadEarlier`). Thiết bị hay máy
bản cũ hơn vẫn gửi và nhận cả phiên như trước.

Có gì ở 3.3.3: không phải chờ đóng hết terminal mới dùng được `tunelo-term-host` mới tải về. Khi mọi terminal đang mở đều là AI
của một phiên đã nghỉ ít nhất 10 phút, tunelo chuyển sang bản mới rồi mở lại từng AI, nối tiếp đúng cuộc trò chuyện cũ. Còn
shell thường đang mở hoặc AI đang chạy thì vẫn chờ như trước.

Có gì ở 3.3.1: phiên Claude chạy trong terminal của máy vẫn báo "đang chạy" khi model nghĩ lâu mà chưa ghi gì (cột AI Agent
hiện biểu tượng đang chạy riêng của từng AI). Terminal mở lại từ thiết bị (đổi tab, Trò chuyện ⟷ Terminal, tải lại trang) cuộn
lên được: `tunelo-term-host` giữ 500 dòng lịch sử và gửi kèm những dòng mới nhất vừa một khung.

Có gì ở 3.1.0: AI của phiên viết thông điệp commit từ phần đã stage (nút trong Source Control; chỉ AI nào khai báo được mới
viết, không có AI mặc định; tệp bí mật chỉ gửi tên). Phiên chưa mở trên máy (chạy ở terminal, đang chờ tin đầu) vẫn có danh sách
lệnh `/` và skill trong chat: tunelo hỏi AI danh sách của thư mục mà không gửi tin nào, theo đúng tài khoản và chế độ nạp cấu hình
dự án của phiên.

Có gì ở 3.0.0: tài khoản là gốc tin cậy (không còn ghép thiết bị, mã Authenticator hay khoá thiết bị trong lệnh cài), lệnh cài một
dòng không tham số, `tunelo login` làm hết việc đăng ký máy, cây lệnh gọn (`logout` gỡ máy khỏi tài khoản, `uninstall` gỡ hẳn),
release chỉ còn file nén. Giao thức lên 3 và Chat chỉ nhận `tunelo` 3.0.0 trở lên: máy 2.x không tự cập nhật lên được, chạy lại lệnh
cài trên trang Máy của Chat.

Có gì ở 2.7.1: gửi ảnh vào terminal của phiên. Thiết bị tải ảnh lên qua kênh mã hoá như file đính kèm của tin nhắn, rồi
`AttachmentSave` lưu nó vào `.tunelo-attachments/<ngày>/` trong thư mục của phiên (cùng kiểm thư mục nhạy cảm, đường dẫn và
`.git/info/exclude` như file của tin nhắn) và trả đường dẫn tuyệt đối để thiết bị gõ vào terminal cho AI đọc.

Có gì ở 2.7.0:

- **Thống kê sử dụng**: tunelo đọc transcript của Claude Code trên máy thành sổ số liệu theo tháng (chỉ số đếm rời transcript,
  khử trùng toàn máy, ghi lại phiên nào do app mở). Thiết bị đọc báo cáo qua kênh mã hoá; luật (context dài, nhiều lượt, việc
  máy móc trên model mạnh nhất, phiên nặng subagent) gửi tối đa một thông báo mỗi luật mỗi phiên. Màn "Sử dụng" trên web xem và
  xoá sổ.
- **Cấu hình dự án theo thư mục**: mỗi thư mục có một mức bật/tắt cấu hình `.claude` (skill, lệnh, hook, quyền) cho phiên chat,
  mặc định tắt, ghi vào nhật ký đồng ý; phiên terminal chạy CLI với nguồn cài đặt của chính nó.
- **Trình duyệt file và source control** cho thư mục làm việc, giới hạn trong thư mục, lọc file bí mật, chặn cấu hình git nguy
  hiểm.
- Terminal: menu phiên hiện thư mục của phiên; thư mục đã mất thì không còn báo phiên đang chạy.
- Nâng `ws`, `zod`, `fast-uri` (vá lỗi phân tích URI).

Có gì ở 2.6.1: chỉ tăng số phiên bản; bản phát hành giờ kiểm danh tính chữ ký macOS trước khi ra, để quyền Toàn quyền truy cập ổ đĩa giữ nguyên qua các lần cập nhật (dùng làm bản thử xác nhận điều đó).

Có gì ở 2.6.0:

- **Dự án báo git remote và nhánh**: mỗi dự án gửi kèm `remote.origin.url` (bỏ mật khẩu; với http(s) bỏ cả tên người dùng, nơi
  token hay nằm) và nhánh đang checkout, để Chat nhận ra cùng một repo trên nhiều máy. Đọc bằng `git config`/`git` chỉ đọc, không
  chạy chương trình nào của repo.
- **Terminal theo phiên**: một phiên AI mở được ngay trong terminal của máy (CLI của chính phiên đó); thiết bị chỉ nêu phiên, còn
  chạy gì do tunelo chọn. Hai thiết bị mở cùng lúc dùng chung một terminal; thoát CLI thì chat gõ tiếp được.
  Claude mở từ terminal của app chạy kèm một hook Stop rỗng (`--settings`, cộng thêm vào cài đặt và hook của người dùng):
  Claude ghi dấu kết thúc lượt vào transcript nên phiên hết "đang chạy" ngay khi lượt xong. Lượt bị ngắt, hook bị tắt, hay
  phiên mở ngoài app vẫn đoán theo transcript (ghi trong một phút gần nhất).
- **Đường dẫn cho quyền Full Disk Access** (tới 3.16.x): khi còn thiếu quyền, máy gửi kèm đường dẫn tệp chạy của tunelo
  (`MachineInfo.agent_binary`). Từ 3.17.0 tunelo không xin quyền này nữa (xem "macOS: quyền vào thư mục được bảo vệ").

Script cài thấy gói npm `tunelo` 1.x thì nhắc `npm uninstall -g tunelo` (không tự gỡ).

## AI hỗ trợ và tài khoản AI

AI Agent không có AI mặc định: mỗi phiên, dự án và yêu cầu liệt kê phiên phải nêu AI (`provider`), thiếu thì máy từ chối
(`ERROR_REASON_PROVIDER_REQUIRED`). Mỗi AI là một adapter trong [`src/providers/`](src/providers/) theo hợp đồng
[`types.ts`](src/providers/types.ts) (`AgentProvider`, `AccountsFacet`); lõi và web chỉ đọc capability, không rẽ nhánh theo id.
Bộ test hợp đồng ([`test/provider-contract.test.ts`](test/provider-contract.test.ts)) chạy cho mọi adapter.

- **Claude Code**: `claude` của máy qua Agent SDK. Nhiều tài khoản: mỗi tài khoản một thư mục `CLAUDE_CONFIG_DIR` ở
  `ai-accounts/claude/<id>/home`, đăng nhập từ thiết bị bằng cách dán mã.
  Phiên Claude còn báo số shell và subagent chạy nền chưa xong (`ThreadSummary.background_tasks`): đếm từ transcript (kết quả có cấu trúc
  `backgroundTaskId` / `async_launched` lúc chạy nền, trừ đi `<task-notification>` lúc xong, dù nó ghi dạng tin nhắn hay lệnh xếp hàng), chỉ tính khi phiên còn được giữ (phiên của máy, terminal của máy, hoặc tiến
  trình `claude` đang chạy), nên thiết bị vẫn hiện phiên đang làm việc dù lượt đã xong.
- **Antigravity**: `agy` của máy (1.5.2 trở lên) qua `agy acp` ([client ACP dùng chung](src/providers/acp/)). Một tiến trình
  `agy acp` phục vụ mọi phiên; chế độ quyền và model lấy từ agy. Cài đặt `toolPermission: "always-proceed"` của agy
  (`~/.gemini/antigravity-cli/settings.json`) chạy mọi công cụ không hỏi, nên phiên của máy đó là toàn quyền (`full-access`) và
  thiết bị không chọn chế độ khác được; muốn được hỏi thì đổi cài đặt đó trong agy. tunelo chỉ đọc cài đặt của agy, không ghi.
  "Luôn cho phép" chỉ nhớ trong phiên ở phía tunelo, agy không nhận "always". Phiên Antigravity có MCP `tunelo` (công cụ tên
  `mcp_tunelo_<tool>`): lệnh ghi luôn hiện thẻ duyệt, không "cho phép cả phiên"; phiên toàn quyền chạy lệnh ghi như bypass của
  Claude. Ở chế độ `auto`/`accept-edits` agy có thể gọi công cụ MCP không hỏi, khi đó lệnh ghi bị dịch vụ từ chối vì chưa duyệt.
  Mật khẩu đã lưu trong lệnh shell của agy chưa có. Thông điệp commit chạy `agy --sandbox` với mọi công cụ bị chặn; hook toàn cục của công cụ khác trong
  `~/.gemini/config/hooks.json` vẫn chạy (agy không tắt được cho một lần chạy). tunelo không cài hook nào vào agy.
  Xoá một phiên Antigravity đưa `brain/<id>` và `conversations/<id>.db` của hội thoại đó (trong `~/.gemini/antigravity-cli`) vào
  Thùng rác của máy, như phiên Claude; thiếu hai đường dẫn này agy không còn liệt kê hội thoại.
- **Tài khoản AI** (trang "Tài khoản AI" của máy): mỗi AI một danh sách và một lựa chọn riêng; đổi tài khoản của AI này không
  đụng phiên AI khác. Tất cả ghi trong `ai-accounts/ai-accounts.json` (không chứa credential).
  - Antigravity lưu đăng nhập trong Keychain chung của người dùng (`gemini`/`antigravity`), nên đổi tài khoản là ghi đăng nhập
    đã lưu vào đó qua `security -i` (giá trị dạng hex, không đi qua dòng lệnh), đọc lại để kiểm, sai thì đặt lại bản cũ. Bản lưu
    nằm ở `ai-accounts/antigravity/vault.json` (0600, mỗi đăng nhập được bọc bằng khoá của tunelo). Thêm tài khoản: đăng nhập
    bằng `agy` trên máy rồi bấm "Lưu tài khoản đang đăng nhập". Đổi bị từ chối khi đang có lượt Antigravity chạy hoặc `agy`
    mở trong terminal (agy tự ghi lại token khi làm mới); phiên rảnh của tunelo tự mở lại trên tài khoản mới. Chỉ macOS.

## Phiên Claude Code hai chiều giữa Chat và máy

Phiên AI Agent là phiên Claude Code bình thường của máy, không phải bản sao:

- **Mở trong Chat, làm tiếp trên máy.** tunelo chạy `claude` của máy qua Agent SDK, ở đúng thư mục đã chọn và với thư mục
  Claude của máy (profile mặc định không đổi `CLAUDE_CONFIG_DIR`; profile khác dùng chung `projects/` qua link). Bản ghi nằm ở
  `~/.claude/projects/<thư mục mã hoá>/<session id>.jsonl` (`entrypoint: sdk-ts`), nên trên máy chỉ cần `cd` vào thư mục đó và
  chạy `claude --resume` (hoặc `claude --resume <session id>`).
- **Mở trên máy, làm tiếp trong Chat.** Hộp thoại Phiên mới › tab "Phiên có sẵn trên máy" liệt kê các phiên trong
  `projects/` của thư mục Claude của máy và của mọi profile (Terminal, IDE, Claude Desktop, Chat), nhóm theo thư mục,
  có tìm kiếm và phân trang. Mở một phiên: lịch sử (tin người dùng, trả lời, tool, diff) hiện ngay; tin nhắn đầu tiên resume
  đúng session id trong thư mục của nó. Thư mục nhạy cảm và cấu hình `.claude` của dự án hỏi đồng ý như phiên mới (thư mục đã
  bật cấu hình dự án thì không hỏi, xem dưới).
- **Lượt gõ trên máy sau đó** (`claude --resume` trong Terminal) hiện trong Chat khi mở lại phiên hoặc gửi tin tiếp; phiên đang
  mở trong tunelo được mở lại để Claude đọc cả phần đó.
- **Mở hai nơi cùng lúc:** phiên "có vẻ đang mở ở nơi khác" khi bản ghi vừa đổi trong 60 giây (lâu hơn thế, khi một `claude`
  đang giữ phiên mà tool chưa có kết quả, tối đa 10 phút, hoặc model chưa trả lời yêu cầu cuối cùng, tối đa 30 phút: lúc model
  nghĩ lâu bản ghi không đổi; cột AI Agent hiện biểu tượng "đang chạy" theo từng AI), khi một `claude` đang chạy ghi
  nó trong `sessions/<pid>.json` của thư mục Claude mà tunelo biết, hoặc khi một tiến trình `claude` đang chạy (bất kể ai mở,
  kể cả với `CLAUDE_CONFIG_DIR` riêng) làm việc trong thư mục của phiên và phiên đổi sau lúc tiến trình bắt đầu (phiên mới
  nhất, mỗi tiến trình một phiên; `--resume <id>` trên dòng lệnh thì đúng phiên đó). macOS/Linux đọc bằng `ps` và `lsof`
  (thư mục làm việc, giờ bắt đầu), giữ 5 giây; Windows chỉ dùng hai cách đầu. tunelo không đọc thư mục cấu hình của ứng dụng
  nào khác. Web hỏi lại trước khi mở. Giới hạn: lượt gõ trên máy trong lúc Chat đang chạy một lượt của cùng phiên không được
  đọc vào.
- **Tên phiên** (2.0.9): theo tên Claude đặt cho phiên, hoặc tên người dùng đặt bằng `/rename` trên máy; cập nhật sau mỗi lượt và
  khi mở lại phiên. Nút + của dự án mở phiên trống (chưa gửi gì); tin nhắn đầu tiên chạy Claude và làm tên tạm.

Đọc ít: danh sách chỉ đọc đầu file (thư mục, câu hỏi đầu) và cuối file (tiêu đề), giữ theo kích thước và giờ sửa; số tin
đếm một lần cho các phiên đang hiện (tối đa 256 MB mỗi lần hỏi) rồi chỉ đếm phần thêm. Mở một phiên dài chỉ đọc 8 MB cuối, bắt
đầu từ một tin người dùng. Nội dung bản ghi chỉ đi tới thiết bị của tài khoản qua kênh mã hoá đầu cuối; tunelo không đọc token Claude.

Phiên đang xem trên một thiết bị theo sát lượt gõ ở terminal (tunelo 2.2.1 trở lên): máy đọc lại nhật ký mỗi 1,5 giây và gửi phần mới, thay vì chỉ
khi mở phiên hay gửi tin. Máy chạy bản cũ chỉ thấy lượt mới khi mở lại phiên: chạy `tunelo update`.

## Trình duyệt của máy: điều khiển từ xa và passkey (2.0.12)

Phiên tunelo mở có thêm 3 tool MCP. Không tool nào trả hình của trang hay thứ người dùng gõ.

- `open_browser(url?)`: mở (hoặc dùng lại) **hồ sơ Chrome riêng của tunelo** (`browser-profile/` trong thư mục cấu hình, 0700), tách
  khỏi hồ sơ Chrome của người dùng; đăng nhập (cookie) trong đó được giữ giữa các phiên. Chrome mở với cổng debug ngẫu nhiên trên
  127.0.0.1 (`--remote-debugging-port=0`), trả `{ cdp_url, ws_endpoint, tab, tabs, headless }` để Claude dùng Playwright
  `chromium.connectOverCDP(cdp_url)` (dùng `browser.contexts()[0]`). Tìm Chrome, Chromium, Edge, Brave
  (hoặc `TUNELO_BROWSER`). Không có màn hình (không ai đăng nhập desktop) thì chạy headless. macOS: hồ sơ dùng keychain giả
  (`--use-mock-keychain`) để Chrome không bao giờ hỏi Keychain trên máy không người; cookie vì vậy chỉ được bảo vệ bằng quyền thư mục.
  Cửa sổ bị che hay ẩn vẫn vẽ và nhận thao tác (`--disable-backgrounding-occluded-windows`…). tunelo dừng thì Chrome đóng theo.
- Tên miền trỏ về IP tự chọn (tunelo 3.106.0+), để mở site chưa có DNS: `tunelo config hosts add <tên miền> <ip>`, `config hosts remove
  <tên miền>`, `config hosts` (xem danh sách). Chỉ trình duyệt của tunelo dùng danh sách này (`--host-resolver-rules`); DNS và tệp hosts của
  máy không đổi. `add` chỉ chạy trong terminal thật và hỏi gõ `yes`, vì tên miền trỏ sai máy chủ thì mật khẩu gõ vào đó bị lộ. Chứng chỉ ở
  cổng 443 không được tin thì lệnh in chủ thể, bên cấp và khoá rồi hỏi riêng; đồng ý thì trình duyệt chấp nhận **đúng khoá đó**
  (`--ignore-certificate-errors-spki-list`, áp cho mọi site trình ra khoá này), các chứng chỉ khác vẫn kiểm như thường. Danh sách ở
  `browser-hosts.json` trong thư mục cấu hình, đọc lúc trình duyệt khởi động; trình duyệt đang chạy thì lệnh hỏi có đóng ngay không. Nhật ký
  đồng ý ghi `browser_hosts`.
- `request_takeover(reason, url?)`: Claude dừng; mọi thiết bị hiện thẻ "Cần bạn thao tác trên trình duyệt của máy" (ngoài transcript,
  phiên hiện "Cần bạn"). "Mở trình duyệt" hiện tab trực tiếp: máy chỉ bật screencast (`Page.startScreencast`, JPEG chất lượng 60,
  tối đa 1600 px, tối đa 10 hình/giây, bỏ hình khi kết nối của thiết bị đang nghẽn) **khi có thiết bị đang xem** và trang web đang
  hiện; người dùng click, kéo, cuộn, gõ (`Input.dispatchMouseEvent` / `dispatchKeyEvent` / `insertText`), đổi tab, thanh địa chỉ chỉ
  đọc. Điện thoại: toàn màn hình, chạm = click, một ngón = cuộn trang, hai ngón = phóng to hình, nút "Bàn phím". Ô đang gõ là ô mật
  khẩu thì web báo và ô nhập của điện thoại thành ô mật khẩu (bàn phím không học). "Trả lại cho Claude" kết thúc: Claude nhận URL,
  tiêu đề, số tab (và `passkey_requests` nếu có), không có hình. Thao tác chỉ được nhận khi takeover đang mở; không ai thao tác 10
  phút thì tự kết thúc và Claude nhận lỗi. Hình và thao tác chỉ đi qua kênh E2E, không lưu, không ghi log, không vào journal.
  Nhật ký đồng ý ghi `browser_control` (thiết bị, site) khi trả lại.
- Menu "+" của dock có mục **Trình duyệt** (tunelo 3.27.0+, máy cần có Chrome/Edge/Brave): thiết bị gửi `BrowserOpen` (mở trình duyệt nếu chưa chạy,
  mở `url` nếu có) và nhận một takeover của chính người dùng, **không hết hạn** (`expires_at` 0, không ai chờ nó); nó kết thúc khi trình duyệt đóng.
  Thanh địa chỉ và các nút tab đi qua `BrowserNavigate` (đi tới địa chỉ, quay lại, đi tiếp, tải lại, tab mới, đóng tab; tab cuối chỉ bị làm trống). Chỉ nhận
  địa chỉ http/https. Đóng tab trong dock chỉ dừng việc xem, trình duyệt và các trang vẫn ở máy; nhiều thiết bị dùng chung một trình duyệt.
  Chrome, Chromium, Edge và Brave đều chạy được (Chrome và Edge đã thử thật trên macOS); Edge tự mở hộp thoại đồng bộ lần đầu, agent đóng nó.
- Sao chép và tải file (tunelo 3.97.0+, `RemoteBrowserInfo.transfer`): nút **Sao chép** hoặc Ctrl/⌘+C trên hình gửi `BrowserCopy`, agent
  đọc chữ đang bôi đen của tab (vùng chọn trong ô chữ, không bao giờ đọc ô mật khẩu, rồi tới vùng chọn của trang và khung cùng origin đang
  focus; tối đa 262 144 ký tự) và trả `BrowserCopied`; web ghi vào clipboard của thiết bị. Ctrl+C vẫn được gửi tới trang. File trang tải
  về được lưu vào `browser-downloads/` trong thư mục cấu hình (0700, tên file là id của trình duyệt, không vào Downloads của người dùng)
  qua `Browser.setDownloadBehavior`. Lệnh này được đặt lại mỗi khi thiết bị bắt đầu xem, vì Playwright của Claude ghi đè lệnh khi nối vào
  (trong lúc đó Claude không nhận được file tải). `BrowserState.downloads` liệt kê file đang tải và đã tải, web hiện 3 file mới nhất kèm
  nút **Lưu**. `BrowserDownloadRead` đọc từng khúc tối đa 512 KiB. Agent chỉ giữ 20 file mới nhất, mỗi file tối đa một giờ, và xoá hết
  khi trình duyệt nối lại, khi xoá hồ sơ hay khi tunelo dừng. Chữ chép và nội dung file không ghi log.
- Tải file đang mở (tunelo 3.108.0+, `RemoteBrowserInfo.save_file`): khi tab đang hiện một file của máy (ảnh, video, văn bản, PDF), nút **Tải xuống**
  gửi `BrowserFileKeep`; agent chép file đó vào `browser-downloads/` rồi web đọc bằng `BrowserDownloadRead` như file trang tải về. Không áp cho thư mục.
- `virtual_authenticator(enable)`: passkey ảo (CDP WebAuthn, CTAP2, có xác minh người dùng) cho mọi tab kể cả tab mở sau, dùng cho
  test E2E app của người dùng; passkey tạo ra chỉ ở trong bộ nhớ, mọi tab dùng chung, mất khi tắt hoặc đóng trình duyệt.
- Phát hiện passkey thật: mỗi trang được tiêm script bọc `navigator.credentials.create/get` (bỏ qua passkey autofill
  `mediation: "conditional"`). Trang đòi passkey khi không bật passkey ảo: web hiện "Trang cần passkey" (mở điều khiển từ xa, chọn
  cách khác, hoặc chờ ở máy), và Claude nhận thông báo kèm kết quả tool kế tiếp (hook PostToolUse). Hộp thoại passkey của hệ điều
  hành vẫn cần người ở máy.
- Xoá hồ sơ (đăng xuất mọi trang): đóng tab trình duyệt trong dock, rồi xoá thư mục `browser-profile/` trong thư mục cấu hình.

## Chụp màn hình (`tunelo-capture`, 3.31.0)

`tunelo-capture` (Rust, [`apps/capture`](../capture), [ADR 0031](../../docs/adr/0031-screen-capture.md)) chạy như tiến trình con của
`tunelo` trên macOS và Windows, cài cạnh `tunelo` (gói phát hành, `tunelo update`, script cài). `tunelo` nói chuyện với nó qua stdin/stdout
([giao thức](../../docs/capture-wire.md)) và tự chạy lại khi nó thoát.

- **Phím tắt toàn cục** mặc định `Ctrl+Alt+A` (⌃⌥A trên Mac): chụp đóng băng mọi màn hình, kéo chọn vùng, chú thích (khung, mũi tên, bút, chữ,
  làm mờ), ảnh vào clipboard. Đổi bằng `tunelo config capture-hotkey <phím>` (ví dụ `⌘⇧4`, `ctrl+shift+s`); `off` tắt, `default` về mặc định,
  không đối số thì in phím hiện tại. `tunelo` đang chạy nhận thay đổi trong vài giây (tệp `capture.json` trong thư mục cấu hình).
- **Nút Chụp màn hình trong ô soạn tin của Chat** gọi `tunelo-capture` của máy đang dùng (trình duyệt nhớ máy; tự chọn khi chỉ một máy cùng hệ
  điều hành đang online), ảnh về khay của chat qua kết nối mã hoá. Máy không có `tunelo-capture` thì Chat dùng chụp của trình duyệt.
- **⌥S / Alt+S từ mọi ứng dụng khi Chat đang mở** (`CaptureShortcut`): trang Chat nhờ máy đang dùng giữ phím; "Thêm vào khay" đưa ảnh vào chat
  đang xem ở cửa sổ Chat được chọn gần nhất, chưa mở chat nào thì ảnh ở clipboard. Đóng trang Chat cuối cùng (hoặc mất kết nối) thì máy nhả phím.
  Thiết bị chỉ được giữ đúng phím này. Ứng dụng khác đã chiếm phím thì phím chỉ chạy trong trang Chat. Quay màn hình (⌥R) vẫn chỉ chạy trong trang.
- **macOS**: lần chụp đầu macOS hỏi quyền **Ghi màn hình** cho `tunelo` (Cài đặt hệ thống → Quyền riêng tư & Bảo mật → Ghi màn hình và âm thanh
  hệ thống). Binary ký Developer ID với identifier `com.hoandat.tunelo.capture` (ghim trong `macos/designated-requirements.txt`), nên quyền giữ
  nguyên qua các bản cập nhật. Gõ tiếng Việt bằng bộ gõ của macOS (Telex, VNI) trong công cụ Chữ.
- **Windows**: bản chưa ký Authenticode; lần đầu SmartScreen/Defender có thể cảnh báo, chọn "Run anyway"/cho phép như với `tunelo.exe`.
- Tắt hẳn: ghi `{"enabled": false}` vào `capture.json` trong thư mục cấu hình của `tunelo`.

## Bảng phải của workspace: Explorer và Source Control (2.7.0)

Thiết bị xem tệp và git của một workspace (một dự án của máy) qua kênh mã hoá đầu cuối: các yêu cầu `Ws*` trong
[`remote.proto`](../../proto/remote/v1/remote.proto) (mục "a workspace's files and git"), mã ở `src/workspace/`.

- **Chỉ theo mã dự án**: thiết bị gửi `workspace_id` (id dự án của máy), không bao giờ gửi đường dẫn tuyệt đối. Đường dẫn
  tương đối được giải `realpath` rồi phải nằm trong thư mục thật của dự án: `..`, đường dẫn tuyệt đối, symlink ra ngoài, vòng
  symlink, tên giả dạng `..` (ký tự Unicode trông giống) đều bị từ chối hoặc không ra khỏi thư mục. Symlink ra ngoài vẫn hiện
  nhưng không mở được; thiết bị, socket, pipe không hiện, không đọc.
- **Tệp bí mật** (dotenv trừ mẫu `.env.example`…, khoá `*.pem`/`*.key`/`id_*`, `.npmrc`, `.netrc`, `credentials`, nội bộ `.git`,
  `.ssh`, `.aws`, `*.tfstate`, `.vault-token`…; so tên sau khi bỏ ký tự vô hình và không phân biệt hoa thường) không liệt kê,
  không đọc, không tìm, kể cả khi bật "hiện tệp ẩn"; trong Source Control vẫn hiện tên nhưng không có diff (kể cả khi là tên cũ
  của tệp đổi tên). Thư mục nhạy cảm của máy (`~/.ssh`, cấu hình tunelo…) cũng bị chặn trong mọi lệnh đọc, và tệp có nhiều hơn
  một hard link không được xem. Stage hoặc commit tệp bí mật cần thiết bị nêu đúng tên tệp đó (`confirm_sensitive`).
- **Chỉ ở thư mục gốc của repo**: git chỉ chạy khi workspace là thư mục gốc của repo (`ERROR_REASON_WORKSPACE_NOT_REPOSITORY_ROOT`
  nếu là thư mục con của repo lớn hơn; Explorer vẫn xem được, không có dấu git); repo đặt `core.worktree` bị từ chối.
- **Explorer (xem)**: trang thư mục tối đa 2000 mục (mặc định 500), con trỏ theo tên, thư mục trước rồi tên tự nhiên; thư
  mục quá 100 000 mục thì từ chối. Cờ gitignore lấy bằng `git check-ignore` cho đúng các mục đang trả; dấu U/A/M từ
  `git status`. Xem tệp: văn bản ≤ 1 MiB, ảnh ≤ 5 MiB (SVG coi là văn bản), còn lại chỉ kích thước. Tìm tên: `git ls-files`
  (ngoài git thì đi cây tối đa 100 000 mục, bỏ `node_modules`), mọi từ phải khớp, tối đa 500. Tìm nội dung: `git grep`
  (không cần ripgrep), tối đa 2000 kết quả, 15 giây, bỏ tệp nhị phân và tệp > 5 MiB.
- **Explorer (thay đổi, 3.109.0)**: lưu tệp văn bản (`WsFileWrite`, ≤ 1 MiB), tạo tệp hoặc thư mục (`WsEntryCreate`), đổi tên tại
  chỗ (`WsEntryRename`), xoá (`WsEntryDelete`, luôn vào Thùng rác của hệ điều hành; Thùng rác không nhận thì không xoá gì), tải
  lên (`WsFileUpload`) và tải về (`WsFileDownload`) từng phần 512 KiB, tối đa 100 MiB một tệp. Lưu phải kèm `revision` của bản
  đã mở: tệp đã đổi trên máy (vd AI vừa sửa) thì từ chối `ERROR_REASON_WORKSPACE_FILE_CHANGED`, chỉ ghi đè khi thiết bị gửi
  `overwrite`. Tên đã có thì từ chối `ERROR_REASON_WORKSPACE_FILE_EXISTS`; tải lên chỉ thay một tệp thường, và chỉ khi có
  `overwrite`. Tệp được thay nguyên cả tệp (ghi tệp tạm cạnh đó rồi đổi tên), giữ quyền và BOM. Đường dẫn qua cùng bộ chặn với phần
  xem: ngoài workspace, tên bí mật, nơi nhạy cảm, tệp nhiều hard link đều bị từ chối; thư mục chứa nơi nhạy cảm không đổi tên,
  không xoá được. Agent cũ trả `ERROR_REASON_UNSUPPORTED_REQUEST`; web chỉ hiện các nút này từ 3.109.0.
- **Explorer (chuyển thư mục, 3.110.0)**: `WsEntryMove` đưa tệp, liên kết (chính nó) hay cả thư mục vào một thư mục khác của
  workspace, giữ tên cũ. Không ghi đè (`ERROR_REASON_WORKSPACE_FILE_EXISTS`), không đưa thư mục vào chính nó hay thư mục con (so
  bằng dev và inode, nên đi qua liên kết cũng bị chặn), cùng bộ chặn với đổi tên. Web chỉ cho kéo thả từ 3.110.0.
- **Theo dõi thay đổi** chỉ khi có thiết bị đang xem (`WsWatch`): `fs.watch` đệ quy, gom 125 ms (tối đa 1 giây), bỏ
  `node_modules`, `dist`, `build`…; đọc lại `git status` sau thay đổi, cách nhau ít nhất 3 giây, và 60 giây một lần dù không
  có sự kiện; chỉ báo `git` khi trạng thái thật sự khác. Trên Linux (watch đệ quy sẽ giữ watch cho mọi thư mục, kể cả
  `node_modules`) hoặc khi hệ điều hành từ chối, tunelo chuyển hẳn sang đọc `git status` mỗi 10 giây và báo `polling` cho thiết bị.
- **Source Control**: status (porcelain v2, tối đa 1000 mục, số dòng +/−), stage/unstage, huỷ thay đổi (thiết bị phải gửi
  `confirm`; tệp chưa theo dõi vào Thùng rác của hệ điều hành theo lô 100, không xoá hẳn; symlink thì chuyển chính link, không
  bao giờ chuyển thứ nó trỏ tới; mục bị đổi giữa lúc liệt kê và lúc chuyển thì không chuyển gì; chỉ khôi phục tệp đã theo dõi sau
  khi Thùng rác nhận hết), commit (**không chạy git hook**: `--no-verify` và `core.hooksPath` trỏ vào một thư mục rỗng tuyệt đối
  của tunelo; **không ký**: repo bật ký commit thì bị từ chối, `ERROR_REASON_GIT_COMMIT_SIGNING`; HEAD tách rời cần
  `allow_detached`), nhánh (danh sách, đổi, tạo), fetch, pull chỉ fast-forward, push không bao giờ force (nhánh chưa có upstream
  thì đẩy lên cùng tên ở origin và đặt upstream; repo dùng Git LFS thì chạy `git lfs pre-push` trước, máy thiếu git-lfs thì từ
  chối `ERROR_REASON_GIT_LFS_MISSING`). Commit, checkout và pull bị từ chối khi đang dở merge, rebase, cherry-pick, revert hay
  bisect (`ERROR_REASON_GIT_OPERATION_IN_PROGRESS`).
- **Nhánh lệch remote (3.11.0)**: pull mặc định vẫn chỉ fast-forward. Pull hoặc push thất bại thì tunelo fetch rồi đếm
  `rev-list --left-right --count @{upstream}...HEAD`, rồi trả `ERROR_REASON_GIT_DIVERGED` (subject `"<ahead> <behind>"`) khi
  nhánh lệch thật: với push là remote có commit máy chưa có, với pull là hai bên đều có commit bên kia chưa có. Quyết bằng số
  đếm chứ không đọc chữ của git hay của host. Lỗi khác (nhánh được bảo vệ, thiếu quyền, thay đổi chưa commit bị đè, fetch hỏng)
  giữ nguyên lỗi gốc. `WsGitRebase{push}` chạy `pull --rebase=merges --no-autostash` với `rebase.updateRefs=false` (giữ commit
  merge, không cất thay đổi, không dời nhánh nào khác), rồi push nếu `push`; không bao giờ force hay reset. Từ chối trước khi chạy khi HEAD tách rời, nhánh chưa có upstream,
  có thay đổi tracked chưa commit (`ERROR_REASON_GIT_UNCOMMITTED_CHANGES`), repo ký commit (`ERROR_REASON_GIT_COMMIT_SIGNING`,
  vì rebase tạo lại commit) hoặc đang dở thao tác. Rebase dừng giữa chừng thì luôn chạy `rebase --abort` để nhánh về đúng như
  trước: có tệp xung đột thì trả `ERROR_REASON_GIT_REBASE_CONFLICT` (subject: tổng số tệp, rồi tối đa 50 tệp, mỗi tệp một dòng),
  dừng vì lý do khác thì trả lỗi gốc của git. Agent cũ trả `ERROR_REASON_UNSUPPORTED_REQUEST`. Mỗi lệnh ghi git trả lời thiết bị
  chậm nhất ở hạn của nó (rebase rồi push dài nhất, khoảng 11 phút), nhưng workspace chỉ được nhả khi git thật sự xong.
- Log phân trang, "committed on
  branch" so với `origin/HEAD` (rồi `origin/main`, `origin/master`, `main`, `master`), và URL trang tạo PR/MR của GitHub hoặc
  GitLab (chỉ https, không kèm thông tin đăng nhập).
- **AI viết thông điệp commit (3.1.0)**: thiết bị gửi `WsGitCommitMessage` kèm id của AI (`provider`), lấy từ AI của phiên.
  Không có AI mặc định: chỉ AI nào có `TextWriter` (khả năng `commit_message` trong `MachineInfo.providers`) mới viết được. Lúc
  này mới có Claude, chạy `claude -p` từ thư mục home, không công cụ, không nguồn cài đặt (không hook, không `.claude`, không
  CLAUDE.md của dự án), không MCP, không lệnh slash, không lưu phiên, bằng tài khoản đang chọn trên máy, model `haiku`, tối đa
  120 giây. AI chỉ đọc danh sách tệp đã stage và patch đã stage (tối đa 200 000 ký tự chia đều theo tệp); tệp bí mật chỉ có tên,
  không có nội dung. Không commit gì và không ghi nhật ký. Không có gì để đọc thì trả `ERROR_REASON_NOTHING_STAGED`.
- **git không bao giờ chạy chương trình do repo chọn và không bao giờ hỏi**: không shell, mọi lệnh có hết giờ và trần đầu ra,
  `GIT_TERMINAL_PROMPT=0`, askpass không trả gì, ssh `BatchMode`, chỉ https/ssh. Trước mỗi lệnh, tunelo đọc cấu hình **của
  chính repo** (phạm vi local/worktree; cấu hình global/system của người dùng vẫn dùng): `credential.helper`, `core.sshCommand`,
  `gpg.*.program`, `filter.*`, `diff.*.textconv`/`command`, `merge.*.driver`, `remote.*.uploadpack`… Lệnh đọc chạy với các
  chương trình đó bị tắt; lệnh ghi hoặc mạng bị từ chối, nêu tên khoá (`ERROR_REASON_GIT_UNSAFE_CONFIG`), để người dùng chạy
  trong terminal. Lệnh mạng còn bị từ chối khi repo tự đặt proxy, chứng chỉ, tắt `sslVerify`, `curloptResolve` hay
  `extraHeader`. Sau lệnh ghi/mạng, cấu hình được đọc lại: repo bị thêm khoá nguy hiểm trong lúc chạy thì báo lỗi. Thiếu đăng
  nhập khi fetch/pull/push trả `ERROR_REASON_GIT_NEEDS_CREDENTIALS` ngay, không treo. git chạy trong nhóm tiến trình riêng: hết
  giờ thì dừng cả git lẫn helper nó mở (remote helper, ssh), mạng chậm dưới 1000 byte/giây trong 30 giây thì dừng; khoá ghi của
  workspace luôn được trả, và nếu dừng cứng để lại `.git/index.lock` thì lỗi nói rõ. Lỗi gửi về thiết bị không bao giờ chứa
  đường dẫn tuyệt đối của máy.
- **Nhật ký đồng ý**: `git_stage`, `git_unstage`, `git_discard` (số tệp khôi phục và số tệp vào Thùng rác), `git_commit`,
  `git_checkout`, `git_branch_create`, `git_pull`, `git_push`, `git_rebase` (ghi ngay khi nhánh đã dời, push sau đó ghi thêm
  `git_push`), `file_write`, `file_create`, `file_rename`, `file_delete`, `file_upload` ghi thư mục workspace,
  mã workspace và số tệp; không bao giờ ghi
  đường dẫn tệp, nội dung, tên nhánh hay thông điệp commit. Mỗi workspace chỉ một lệnh git ghi tại một thời điểm
  (`ERROR_REASON_GIT_BUSY`).

## Cấu hình `.claude` của dự án trong phiên chat

Phiên chat chỉ nạp cấu hình của người dùng (`settingSources: ['user']`) cho tới khi thư mục được bật cấu hình dự án. Bật một lần
cho một thư mục từ thiết bị (`ProjectConfigSet`, mức `FULL`): máy nhớ trong `<thư mục config tunelo>/data/project-config.json`
(0600), áp cho thư mục đó và mọi thư mục con (thư mục gần nhất được đặt thắng), cho phiên mới, phiên mở lại (resume) và phiên mở
từ "Phiên có sẵn trên máy", không cần tick từng phiên. `FULL` nạp cả settings, hook, luật quyền, skill, lệnh và `CLAUDE.md` của
dự án, như một thư mục đã tin trong terminal. Phiên rảnh đang mở ở đó đóng lại và mở tiếp (cùng hội thoại) ở tin nhắn sau; phiên
đang chạy giữ mức cũ tới lúc đó. `ThreadSummary.project_config` cho thiết bị biết phiên đang chạy với mức nào (để hiện "chưa nạp
skill của dự án" và nút bật). Nhật ký đồng ý ghi `project_settings` với thiết bị, thư mục và `level:full`/`level:off`. Thư mục
nhạy cảm chỉ bật được trên máy (`tunelo trust`). Tick "Nạp cấu hình .claude" từng phiên (`Consent.project_settings`) vẫn chạy
cho thiết bị cũ ở thư mục chưa đặt mức; thư mục đã tắt (`OFF`) thì tắt cả phiên mở bằng tick đó, từ lượt kế tiếp của phiên.

Không có mức "chỉ skill và lệnh": Claude Code nạp cấu hình dự án nguyên khối, và skill của dự án tự mang hook và `allowed-tools`
trong front matter, có hiệu lực khi skill chạy kể cả khi chỉ nạp riêng skill (thử với `claude` thật:
`TUNELO_REAL_CLAUDE=1 pnpm exec vitest run test/project-config-real-claude.test.ts`).

Terminal của phiên (mở phiên trong terminal) chạy `claude` với nguồn cài đặt mặc định của CLI (người dùng, dự án, local; không
`--setting-sources`): skill và lệnh của dự án hiện như ở mọi terminal, sau hộp thoại tin thư mục của chính CLI.

## Knowledge cho AI ở terminal

`tunelo mcp --knowledge` (từ 3.111.0, ADR 0053) là MCP chỉ đọc cho Claude Code mở ngoài tunelo: tìm, đọc, xem bài mới và liệt kê bài trong
Knowledge, không có công cụ nào khác. Đăng ký một lần trên mỗi máy, rồi mở phiên mới:

```bash
claude mcp add --scope user tunelo-knowledge -- tunelo mcp --knowledge
```

Cần tunelo đang chạy nền và đã đăng nhập. Phiên do tunelo mở không dùng MCP này (đã có `tunelo`).

## Đồng bộ trí nhớ AI với Knowledge

Bộ sưu tập Trí nhớ trong Knowledge của Chat là bản gốc (ADR 0040); file trí nhớ của Claude Code, Codex và Antigravity trên máy là
bản dựng lại. Mỗi 10 phút tunelo chạy một lượt (không chồng lượt), bằng đăng nhập Chat của máy, chỉ khi máy phục vụ nhóm công cụ `kb`:

- **Thu**: file `*.md` trong `<thư mục Claude>/projects/<dự án>/memory/` (trừ `MEMORY.md` và file tunelo dựng chưa bị sửa),
  `~/.codex/memories/*.md`, knowledge item của Antigravity (`~/.gemini/antigravity*/knowledge/*/`). Mỗi mục gửi bằng
  `kb_remember` theo repo: repo là remote `origin` của thư mục làm việc (`host/owner/name`, chữ thường); thư mục home là trí nhớ
  chung; thư mục không có remote thì không đồng bộ. Mục giống hồ sơ sự cố (từ tấn công, xâm nhập, IOC, «sự cố» kèm điều tra hay
  bảo mật, IPv4 công khai) hay chứa bí mật ở lại máy; mục máy chủ từ chối (chủ đề đầy, bị ẩn) cũng ở lại. Gửi xong, file chuyển vào
  `<dữ liệu tunelo>/memory-sync/harvested/` (không xoá) và dòng chỉ trỏ tới nó rời `MEMORY.md`; file đổi trong lúc gửi thì đợi lượt
  sau. Knowledge item của Antigravity không bị chuyển: tunelo nhớ đã thu theo hash nội dung. File dựng bị sửa tay chỉ gửi các dòng
  không có ngày (dòng viết tay), vào đúng chủ đề và phạm vi ghi trong dấu `kb-sync`. Trí nhớ tạm dừng hoặc máy chủ Chat cũ không
  hiểu tham số: dừng lượt.
- **Dựng**: đọc toàn bộ trí nhớ (mọi phạm vi), bỏ chủ đề của máy khác, của chat và chủ đề nhạy cảm. Claude: mỗi chủ đề một
  `kb-<slug>.md` có dấu `kb-sync` trong thư mục memory của dự án, cộng một khối giữa `<!-- tunelo:kb-memory:start -->` và
  `...:end -->` trong `MEMORY.md` (phần ngoài khối giữ nguyên; quá 200 dòng thì chủ đề chung gom vào `kb-global.md`; dấu khối hỏng
  thì không ghi file đó, báo `block_broken`). Codex và Antigravity: file trong `<dữ liệu tunelo>/memory-sync/render/` và một khối
  có dấu trong `~/.codex/AGENTS.md`, `~/.gemini/GEMINI.md` (chỉ khi công cụ có trên máy) chỉ file nào đọc ở repo nào. Không ghi
  vào thư mục nằm trong repo git (báo `target_in_repo`).
- **Dọn**: sau lượt thu có mục mới (tối đa mỗi giờ) và mỗi ngày, máy xin lease và gia hạn giữa các nhóm; chỉ máy giữ lease cho
  Claude của máy (không công cụ, không trí nhớ) đề xuất gộp, viết lại, bỏ dòng, đổi phạm vi. Thay đổi đúng lược đồ và đúng chữ như
  đã đọc được áp ngay bằng `kb_memory_apply`, mỗi lô tối đa 20; thay đổi phá huỷ tối đa 20 mỗi lượt, 60 mỗi ngày; chủ đề của repo
  hay máy không bị đổi thành chung. Không có Claude đăng nhập: bỏ dọn.

- **Quy tắc AI** (ADR 0047): giữa thu và dựng, tệp `*.md` chữ thường của `<thư mục Claude>/rules/` đồng bộ qua `kb_rules_read`,
  `kb_rules_put`. Tệp đúng y bản AgentKit cài (hash trong `~/.agentkit/adapters/*/*/.agentkit/native-skill-hashes.json`) không gửi;
  bộ cài ghi đè quy tắc đã sửa thì bản của người dùng được viết lại. Hai máy cùng sửa một quy tắc đã đồng bộ: bản sửa sau thắng, bản cục bộ bị thay cất ở
  `<dữ liệu tunelo>/memory-sync/rules-replaced/`; bản máy chưa từng đồng bộ hay bản kiểm duyệt giữ lại không bị bản máy khác ghi đè. Xoá ở một máy là xoá mọi máy. tunelo viết `tunelo-rules-sync.md` (không đồng bộ) nói
  quy tắc và ghi nhớ của repo luôn ưu tiên; Codex và Antigravity đọc quy tắc ở `<dữ liệu tunelo>/memory-sync/render/rules/`.
- **Kiểm duyệt mục toàn máy** (ADR 0047): quy tắc thêm hay sửa và dòng trí nhớ chung chỉ gửi khi Claude của máy đề xuất (so với quy tắc
  chung, trí nhớ chung và chủ đề của từng repo) và Jev, từ tóm tắt trừu tượng của đề xuất, chắc chắn chọn đồng bộ. Jev chọn không hay
  không chắc: quy tắc ở lại máy (không hỏi lại tới khi tệp đổi), dòng trí nhớ không gửi. Không có Claude hay khoá Advisor: chờ lượt sau.

Mỗi bước báo `kb_memory_sync_report` (chỉ số đếm và mã lỗi ngắn); phiên chat không thấy công cụ này. Trạng thái giữa các lượt
(lần dọn cuối, số thay đổi trong ngày, item Antigravity đã thu) ở `<dữ liệu tunelo>/memory-sync/state.json`. Cấu hình trong
`config.json`: `"memorySync": { "enabled": false }` tắt hẳn, `"machine": "<tên>"` đặt tên máy (mặc định hostname chữ thường),
`"consolidate": false` tắt phần dọn.

**Bộ AI** ([ADR 0050](../../docs/adr/0050-ai-kit-registry.md)): cuối mỗi lượt (kể cả khi tắt đồng bộ trí nhớ; cần nhóm `kb` và đã đăng
nhập Chat), máy kiểm tối đa 3 đề xuất plugin của `kb_kit_review_queue` trong `<dữ liệu tunelo>/ai-kit/review/` (xoá sau mỗi đề xuất):
đường dẫn không ra ngoài thư mục plugin, `claude plugin validate` (thiếu lệnh thì kiểm `plugin.json` và front matter của skill bằng
code), bộ lọc bí mật và hồ sơ sự cố của đồng bộ trí nhớ, IP, tên mạng riêng, tên máy, người dùng và thư mục nhà, cú pháp script
(`bash -n`, `python3 -m py_compile` với cache ngoài thư mục plugin, `node --check`; thiếu trình kiểm thì ghi bỏ qua). `claude plugin
eval` không chạy (nó chạy prompt và script của plugin dưới tên chủ), báo cáo ghi bỏ qua. Trượt một bước: từ chối kèm lý do. Qua hết:
Claude của máy đọc thay đổi so với bản gốc, Jev quyết định từ tóm tắt trừu tượng (chắc chắn phát hành: duyệt; chắc chắn không: từ
chối; không chắc: chờ chủ duyệt tay). Không có Claude hay khoá Cố vấn: không kiểm, chờ lượt sau. Máy có `"aiKit": { "marketplace":
"<owner>/<repo>" }` trong `config.json` còn giữ lease phát hành: bản sao repo ở `<dữ liệu tunelo>/ai-kit/marketplace` (clone bằng
`gh`, thiếu `gh` thì git qua https), chỉ ghi lại `plugins/<tên>/` của bản mới duyệt, gỡ plugin đã xoá bằng `git rm`, dựng lại
`.claude-plugin/marketplace.json`, một commit mỗi lượt rồi push (bị từ chối thì lấy lại và thử một lần), sau đó `kb_kit_publish_done`.
Không đặt `marketplace` thì máy không phát hành và không cài; `"publish": false` thì chỉ cài, không phát hành.
Máy có `marketplace` cài plugin của chủ mỗi lượt: chưa có marketplace thì `claude plugin marketplace add`, có rồi thì `update` (tên
marketplace lấy từ `claude plugin marketplace list --json`); plugin `global` cài và bật ở phạm vi người dùng; plugin `repo` cài nhưng
tắt ở phạm vi người dùng, bật bằng `enabledPlugins` trong `.claude/settings.local.json` của từng thư mục dự án cùng repo (và thư mục gốc của bản clone chứa nó), và của thư mục workspace chứa
bản clone của repo ngay bên trong (giữ mọi
khoá khác, ghi qua tệp tạm; JSON hỏng hoặc git không bỏ qua tệp đó thì không ghi, báo lỗi; không đụng `settings.json`); bản khác
marketplace thì `update`; plugin bị xoá trên máy chủ thì gỡ và bỏ khoá `enabledPlugins`. `requirements.txt` của plugin đổi nội dung
thì chạy pip của venv skill dùng chung (`~/.claude/skills/.venv`), mã băm giữ ở `<dữ liệu tunelo>/ai-kit/install-state.json`.
Plugin của marketplace khác không bao giờ bị đụng. `"replaceSkills": true` (mặc định tắt, chủ bật từng máy): plugin đã bật mà có
skill trùng tên thư mục ở `~/.claude/skills/` hay `.claude/skills/` của dự án (thư mục git không theo dõi) thì chuyển thư mục cũ vào
`<dữ liệu tunelo>/ai-kit/replaced/<ngày>/`, không xoá; bỏ qua thư mục của AgentKit, `synced`, `.venv` và liên kết. Mọi máy gửi
`kb_kit_machine_report` khi danh sách đổi, không đổi thì mỗi giờ: plugin của chủ, marketplace và kết quả cập nhật, plugin bên thứ
ba (tên, marketplace, phiên bản), số skill và phiên bản bộ AgentKit, phiên bản tunelo, mã lỗi gần nhất của kiểm, phát hành, cài;
không có đường dẫn hay tên máy, người dùng. Phiên AI có `kb_kit_list`, `kb_kit_get`, `kb_kit_propose` (không thẻ duyệt, trừ
phiên có tin nhắn của người khác) và `kb_kit_rollback` (luôn hỏi trên thiết bị).
Thay vì chép từng tệp, phiên đưa `dir` (đường dẫn tuyệt đối): `kb_kit_propose` đọc cả thư mục plugin rồi gửi `files` (bỏ `.git`,
`__pycache__`, `*.pyc`, `.DS_Store`, `node_modules`; từ chối liên kết, tệp đặc biệt, tệp `.env*`, quá 300 tệp hay quá 900 KiB sau mã
hoá), `kb_kit_get` ghi bản vào thư mục mới hoặc rỗng và chỉ trả danh sách đường dẫn; `dir` phải nằm trong thư mục làm việc của
phiên, thư mục trusted/pinned của máy, `~/.claude/skills` hoặc `<dữ liệu tunelo>/ai-kit/` (không phải đường dẫn nhạy cảm, không bao
giờ trong `ENV production` hay ổ mã hoá `/Volumes/ENV-*`), ngoài đó thì từ chối.

## Đọc tin tự động: đã gỡ

Từ ngày 18/12/2026 tunelo không còn đọc tin tự động (tin an ninh từ các nhóm, tin Kiến trúc từ Telegram và mạng mở), không còn
chấm tin bằng AI cho Chat, và các lệnh, công cụ MCP đi kèm cũng đã bỏ. Khung yêu cầu cũ của web về nguồn tin nhận
`UNSUPPORTED_REQUEST`. File dữ liệu cũ của các phần này trên máy không bị tự xoá.

## Dự án (2.0.7)

Cột AI Agent nhóm phiên theo máy → dự án → phiên; phiên ngoài mọi dự án nằm ở "Khác". Danh sách dự án lưu trên máy trong
`config.json` của tunelo (ghi nguyên tử): id, tên, thư mục, ghim, thứ tự, cài đặt mặc định cho phiên mới (model, chế độ quyền,
nạp `.claude` của dự án). Mọi thay đổi gửi ngay tới mọi thiết bị đang kết nối.

- **Thêm**: chọn thư mục có sẵn (thư mục nhạy cảm phải đồng ý, ghi nhật ký `project_add`); **clone** từ git (chỉ `https://` hoặc
  ssh, không kèm mật khẩu/token; có tiến trình và huỷ, huỷ hay lỗi thì xoá đúng thư mục clone vừa tạo); **tạo mới** một thư mục
  (+ `git init`). Clone và tạo mới không bao giờ ghi vào thư mục đã tồn tại hay thư mục nhạy cảm; tên thư mục chỉ là một phần
  đường dẫn.
- Mọi lệnh git của tunelo tắt chương trình do repo tự đặt (`core.fsmonitor`, hooks qua `core.hooksPath`), clone không dùng
  template hook và chỉ cho giao thức https/ssh, không hỏi mật khẩu (`GIT_TERMINAL_PROMPT=0`, ssh `BatchMode`).
- Trạng thái git mỗi dự án (nhánh, số file đổi, ahead/behind) đọc bằng `git status --porcelain=v2`, giữ 1 phút và đọc lại khi một
  phiên trong dự án xong lượt. Dự án mất thư mục hiện "Thư mục không còn trên máy".
- Nút **+** của dự án mở phiên ngay với cài đặt mặc định và câu đầu gợi ý; menu dự án: phiên mới (tuỳ chỉnh), đổi tên, ghim,
  chuyển lên/xuống, cài đặt, **gỡ** (chỉ bỏ khỏi danh sách, thư mục giữ nguyên). Gợi ý "Thêm làm dự án?" lấy từ thư mục đã có
  phiên (của tunelo và `~/.claude/projects`). Máy cũ hơn 2.0.7: web giữ cột như cũ.

## Lưu trữ và xoá phiên (2.0.6)

Menu ⋮ của phiên (và của dòng phiên ở cột trái: rê chuột, nhấn giữ trên điện thoại) có "Lưu trữ" và "Xoá phiên".

- **Lưu trữ** chỉ ẩn phiên khỏi danh sách trên mọi thiết bị (bộ lọc "Đã lưu trữ" để mở lại hay bỏ lưu trữ); không đụng file nào.
- **Xoá phiên** dừng tiến trình `claude` của phiên, chuyển vào **Thùng rác của hệ điều hành** (không xoá vĩnh viễn): bản ghi
  `<thư mục Claude>/projects/<thư mục>/<session id>.jsonl` và thư mục `<session id>/` bên cạnh của mọi phiên AI thread đó đã chạy,
  cùng đúng các tệp mà tin nhắn của thread đã lưu trong `.tunelo-attachments/` (tệp thường, không link, không nhạy cảm). Sau đó
  xoá journal của tunelo, ghi nhật ký đồng ý (`delete_session`) và báo mọi thiết bị. macOS dùng `trashItemAtURL` (như Finder),
  Windows dùng Recycle Bin, Linux `gio trash` (máy thiếu `gio` thì báo lỗi rõ); Thùng rác từ chối thì không xoá gì. Phiên đang chạy một lượt: web hỏi "Dừng và
  xoá". Phiên có vẻ đang mở ở nơi khác (đổi sau lần cuối tunelo ghi): web cảnh báo trước khi xoá. Máy cũ hơn 2.0.6: web ẩn mục.

## Ảnh và tệp đính kèm (2.0.5)

Ô nhập của phiên nhận tệp bằng nút đính kèm (điện thoại có thêm chụp ảnh), dán, hoặc kéo thả vào bất kỳ đâu trong phiên. Tệp đi
từng khúc 512 KB qua kênh mã hoá đầu cuối, không qua server Chat, ngay khi được thêm; có tiến trình, huỷ, thử lại.

- **Ảnh** PNG, JPEG, GIF, WebP (nhận theo byte của tệp) tới 3,75 MB đi thẳng cho Claude dạng ảnh. Ảnh lớn hơn, cạnh trên
  8000 px hay định dạng khác (HEIC…) được trình duyệt thu nhỏ trước. tunelo giữ ảnh cùng phiên trong thư mục dữ liệu của nó để
  thiết bị xem lại trong lịch sử (tải lại qua kênh mã hoá khi xem).
- **Tệp khác** lưu trong thư mục của phiên ở `.tunelo-attachments/<yyyy-mm-dd>/<tên>`; tin nhắn gửi Claude kèm đường dẫn tương
  đối. Tên tệp chỉ giữ phần cuối, bỏ ký tự hệ điều hành cấm, trùng thì thêm `(2)`. Thư mục đính kèm là link ra ngoài, hay đích
  nhạy cảm, đều bị từ chối. Trong repo git, `.tunelo-attachments/` được thêm vào `.git/info/exclude` (không sửa `.gitignore`).
- Giới hạn: 25 MB mỗi tệp, 10 tệp và 50 MB mỗi tin; tệp tải lên mà không gửi bị xoá sau một giờ. Máy cũ hơn 2.0.5 không nhận tệp:
  web ẩn nút đính kèm, dán hay kéo thả thì nhắc `tunelo update`.

## macOS cần phiên đăng nhập GUI

Bản chạy nền là LaunchAgent `com.hoandat.tunelo` trong phiên GUI của người dùng, và khoá máy nằm trong login Keychain. Mac không ai
đăng nhập (headless, tắt tự đăng nhập) không chạy được tiến trình nền, và qua SSH thì Keychain bị khoá. Bật tự đăng nhập, hoặc đăng
nhập GUI một lần sau mỗi lần khởi động máy.

## macOS: quyền vào thư mục được bảo vệ (3.17.0, không còn Full Disk Access)

tunelo chỉ dùng các quyền mặc định macOS cho mọi chương trình, giống Claude Code chạy trong Terminal, và không bao giờ xin Full
Disk Access (quyết định 18/11/2026). Mã: [`src/safety/mac-folders.ts`](src/safety/mac-folders.ts).

- macOS bảo vệ Desktop, Documents, Downloads, iCloud Drive (`~/Library/Mobile Documents`), từng thư mục của nhà cung cấp đám mây
  trong `~/Library/CloudStorage` và từng ổ trong `/Volumes` (trừ ổ khởi động). Máy gửi danh sách này kèm trạng thái
  (`MachineInfo.mac_folders`: chưa hỏi, đang hỏi, đã cho, bị từ chối).
- tunelo không chạm vào bên trong thư mục nào chưa được cho: mở phiên (kể cả Cố vấn và mở lại phiên có sẵn), duyệt thư mục, thêm,
  tạo hay clone dự án, mở terminal ở đó đều bị từ chối với `ERROR_REASON_MAC_FOLDER_ACCESS` (subject là thư mục được bảo vệ). Liệt
  kê thư mục home chỉ đọc tên, không nhìn vào trong để tìm git.
- Web hiện hộp thoại hỏi người dùng. Bấm "Xin quyền" thì thiết bị gửi `MacFolderAccessAsk`; máy ghi vào nhật ký đồng ý
  (`mac_folder_access`) rồi thử thư mục trong một tiến trình con (`tunelo mac-folder-access <đường dẫn>`, lệnh ẩn), nên hộp thoại
  của macOS mà không ai bấm chỉ giữ tiến trình con đó (tối đa 5 phút), không bao giờ treo tunelo. Hộp thoại web cho mở màn hình máy
  để bấm Cho phép từ xa. Câu trả lời của macOS lưu ở `config.json` (`macFolders`); bị từ chối thì chủ máy bật lại ở Cài đặt hệ
  thống › Quyền riêng tư & Bảo mật › Tệp và thư mục rồi bấm "Kiểm tra lại".
- Máy đã cấp Full Disk Access cho tunelo trước 3.17.0 coi mọi thư mục là đã cho, không hỏi gì. `OpenDiskAccessSettings` bị từ chối
  (`UNSUPPORTED_REQUEST`); script cài, `tunelo login` và `tunelo status` không còn mở hay nhắc cài đặt nào.
- Sandbox cho tiến trình AI (3.20.0, [`src/safety/mac-sandbox.ts`](src/safety/mac-sandbox.ts)): `claude` và `agy` chạy trong
  `sandbox-exec` (allow default) cấm các thư mục được bảo vệ chưa được cho (thêm Music, Movies, Pictures) và dữ liệu của app khác
  (`~/Library/Containers`, `Group Containers` trừ Docker, Danh bạ, Lịch). Lệnh nào đi vào đó (kể cả `find /`, `ls ~`) nhận
  "Operation not permitted" ngay, không có hộp thoại macOS và không treo; mọi tiến trình con kế thừa sandbox. Kiểm 18/11/2026:
  `claude -p` trong sandbox vẫn đăng nhập, gọi API, chạy Bash. Máy có Full Disk Access thì không sandbox. Cấp thêm một thư mục
  thì phiên khởi động lại (rảnh: ngay; đang chạy: hết lượt) và tiến trình agy dùng chung khởi động lại khi không còn phiên mở.
  Cài đặt Claude Code bật `sandbox.enabled` thì phiên đó không bọc (sandbox không lồng được).
- Terminal (3.21.0): `tunelo-term-host` là chương trình riêng với macOS (LaunchAgent riêng, quyền riêng). Mọi tiến trình nó mở
  (shell, CLI của AI trong tab terminal) chạy trong cùng sandbox: `open` mang `sandbox` (luật sandbox) và term-host chạy
  `sandbox-exec -p … /bin/sh -c 'cd …; exec …'`, nên nó không tự nhìn vào thư mục làm việc (macOS không hỏi về term-host khi mở
  tab). Khi người dùng bấm "Xin quyền", tunelo gửi `probe` cho term-host để nó đọc thư mục một lần trong luồng riêng: macOS hỏi
  luôn cho term-host trong lúc người dùng đang chờ, không hỏi lén về sau. term-host cũ bỏ qua `sandbox` và `probe`.
- Danh sách và thu hồi (3.22.0): trang máy trên web liệt kê mọi thư mục được bảo vệ kèm trạng thái để xin quyền trước khi làm
  việc. Thư mục đã cho có nút "Thu hồi" (`MacFolderAccessRevoke`, ghi `mac_folder_access` chi tiết `revoke`): tunelo xoá câu trả
  lời trong `macFolders`, thư mục về "chưa hỏi", sandbox của tiến trình AI mở từ đó lại cấm nó và phiên Trò chuyện khởi động lại
  như khi cấp thêm; terminal đang mở vẫn vào được tới khi mở lại. macOS không bị đổi gì (quyền đã cho vẫn ở Cài đặt hệ thống).
  Máy có Full Disk Access từ chối (`UNSUPPORTED_REQUEST`) vì mọi thư mục đều mở.
- Trong phiên AI (3.19.0), cuộc trò chuyện không bao giờ kẹt vì một hộp thoại của macOS không ai bấm:
  - Claude Code: hook `PreToolUse` (mọi tool, mọi chế độ) trả `ask` cho lời gọi nhắc tới thư mục chưa được cho, nên lời gọi đi qua
    thẻ duyệt (`canUseTool`). agy: thẻ của `session/request_permission` (lệnh shell, sửa file, MCP). Thẻ mang
    `ApprovalItem.mac_folder` và không bao giờ "cho phép cả phiên". Cho phép thì tunelo hỏi macOS và chờ tối đa 45 giây
    (`MAC_ASK_IN_TURN_MS`): macOS cho thì lời gọi chạy; từ chối hoặc không ai trả lời thì lời gọi bị từ chối kèm lời giải thích cho
    AI, và AI làm tiếp. Từ chối thẻ cũng vậy.
  - Mọi AI (core, `watchMacStall`): lời gọi tool nhắc tới thư mục chưa được cho mà chạy quá 60 giây (`MAC_STALL_MS`, không tính lúc
    còn thẻ chờ người dùng) thì tunelo dừng lượt và ghi `ErrorItem.mac_folder`; tin nhắn tiếp theo tới AI bình thường, web có nút
    xin quyền thư mục đó. Đây là lớp chặn cho thao tác đọc của agy (không qua thẻ) và lời gọi chưa thấy đường dẫn trước.
  - Khi macOS bắt đầu hỏi một thư mục (`MAC_FOLDER_ACCESS_ASKING`), web tự mở hộp thoại kèm nút mở màn hình máy.
- Giới hạn: hộp thoại của macOS chỉ bấm được trên Mac (hoặc qua màn hình máy). `tunelo-term-host` chạy dưới launchd riêng nên
  macOS hỏi quyền cho terminal riêng. Đường dẫn tunelo không thấy được (symlink, biến môi trường khác `$HOME`, tên thư mục không
  kèm `/`) không bị chặn trước; lớp dừng lượt chỉ bắt lời gọi có đường dẫn thấy được.

## Linux: dịch vụ systemd của người dùng (2.2.0)

Cần Linux dùng glibc (Ubuntu, Debian, Fedora…; Alpine/musl chưa hỗ trợ) chạy systemd, có `systemctl`. Tiến trình terminal `tunelo-term-host` build trên Ubuntu 22.04 nên cần glibc 2.35 trở lên (Ubuntu 22.04+, Debian 12+, Fedora gần đây); máy cũ hơn vẫn chạy agent nhưng không có terminal (quyết định 11/11/2026, Jev 0,93). Mã:
[`src/systemd-service.ts`](src/systemd-service.ts).

- Bản chạy nền là **user unit** `~/.config/systemd/user/tunelo.service` (chạy `tunelo run`, `Restart=always`, `RestartSec=10`,
  luôn đặt `TUNELO_HOME`, PATH là `%h/.local/bin:/usr/local/bin:/usr/bin:/bin` cộng các thư mục PATH lúc cài, log ghi tiếp vào
  `agent.log`). Không cần root, tunelo không bao giờ tự gọi `sudo`. `tunelo update` thay file chạy rồi để `Restart=always` chạy lại.
- `tunelo login` kiểm máy chạy được dịch vụ **trước khi** đăng nhập. Không có systemd (container, WSL không bật systemd) hoặc
  không tới được phiên systemd của người dùng (shell SSH/`su`/`sudo` thiếu `XDG_RUNTIME_DIR`) thì báo kèm cách xử lý, rồi chỉ đăng
  nhập cho tunnel (máy không vào AI Agent).
- User unit chỉ chạy khi người dùng đang đăng nhập, trừ khi bật **linger**. tunelo thử `loginctl enable-linger` không cần mật khẩu;
  không được thì vẫn cài và chạy, rồi in lệnh để chủ máy chạy một lần: `sudo loginctl enable-linger <user>`.
- `tunelo stop` / `start` (lệnh ẩn) / `uninstall` dừng, bật, gỡ unit thật (máy chưa cài thì `stop`/`start` báo lỗi rõ).
- Kiểm: `tunelo status`, `systemctl --user status tunelo`, `journalctl --user -u tunelo` (sự kiện của systemd), log của tunelo ở
  `agent.log` (`tunelo logs -f`).
- `claude` phải cài cho **chính người dùng chạy tunelo** (thường ở `~/.local/bin`, đã có trong PATH của unit). `claude` cài riêng cho
  root (link `/usr/local/bin/claude` trỏ vào `/root/.local`) thì người dùng khác không chạy được, tunelo không thấy provider.
- Kho khoá: Linux không có Keychain/DPAPI, nên khoá máy và khoá niêm phong là tệp 0600 trong thư mục cấu hình (không dùng
  libsecret/secret-service). Giới hạn: ai đọc được thư mục cấu hình là đọc được khoá máy, mở được token và khoá Cố vấn đã lưu.
- Khác macOS: không có thư mục được macOS bảo vệ (`MachineInfo.mac_folders` rỗng).
  Trình duyệt của máy tìm Chrome/Chromium như hệ khác. Thùng rác dùng `gio trash`. Cổng đang nghe (cho chuyển tiếp `localhost` của
  Localman) đọc bằng `lsof`, máy thiếu `lsof` thì dùng `ss -Hltnp`.

## Gỡ

- Chỉ gỡ máy khỏi tài khoản: `tunelo logout` (hoặc xoá máy ở trang Quản lý máy trong Chat). Máy biến khỏi AI Agent, grant
  `tunelo-agent` của máy ở IdP bị thu hồi; `tunelo login` lại (chủ bấm Đồng ý) là quay về, giữ mục máy cũ.
- Gỡ hẳn: `tunelo uninstall` ([`src/commands/uninstall.ts`](src/commands/uninstall.ts)). Nó chạy `logout` (mất mạng thì cảnh báo và
  đi tiếp; khi đó xoá máy trên web), rồi xoá:
  - dịch vụ nền và tiến trình terminal cùng unit của chúng: macOS LaunchAgent `com.hoandat.tunelo` và
    `com.hoandat.tunelo.term-host` (trong `~/Library/LaunchAgents/`); Linux user unit `~/.config/systemd/user/tunelo.service` và `tunelo-term-host.service`;
    Windows giá trị `tunelo` và `tunelo-term-host` dưới `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` và các tệp `run-agent.*`;
  - mục Keychain `com.hoandat.tunelo` (`machine-key`, `session-key`) trên macOS; trên Windows (DPAPI) và Linux khoá là tệp trong thư
    mục cấu hình;
  - thư mục cấu hình đang dùng (`~/.config/tunelo`, hoặc `$XDG_CONFIG_HOME/tunelo`, hoặc `TUNELO_HOME`); trên macOS thêm
    `~/Library/Application Support/tunelo` nếu có;
  - macOS, Linux: `~/.local/bin/tunelo`, `~/.local/bin/tunelo-term-host` và các bản `*.old*` cạnh chúng; dòng
    `export PATH="$HOME/.local/bin:$PATH"` trong `.zprofile`, `.bash_profile`, `.profile`, `.bashrc`, `.zshrc` chỉ khi
    `~/.local/bin` đã trống (thư mục dùng chung với công cụ khác);
  - Windows: bỏ `%LOCALAPPDATA%\tunelo` khỏi PATH của người dùng, rồi một tiến trình tách rời xoá `%APPDATA%\tunelo` và
    `%LOCALAPPDATA%\tunelo` vài giây sau khi `tunelo` thoát (Windows không xoá được tệp đang chạy).

Tài khoản AI nằm trong thư mục cấu hình (`ai-accounts/`, và `claude-profiles/` của bản trước 3.3), nên `uninstall` xoá luôn
chúng mà không đăng xuất từng tài khoản; xoá tài khoản Claude trên trang "Tài khoản AI" trước để claude thu hồi phiên đăng nhập
của nó. `~/.claude`, `~/.gemini` và mục Keychain của agy không bị đụng (agy giữ đăng nhập đang dùng lúc gỡ).

### Lên bản có tài khoản AI theo từng AI

Bản này không đọc dữ liệu của bản cũ và không chạy với web bản cũ. Trên máy đang có tunelo cũ: chạy `tunelo uninstall` của bản
cũ, chạy lại lệnh cài ở mục [Cài](#cài), `tunelo login`, rồi đăng nhập lại các tài khoản Claude trên trang "Tài khoản AI".

## Phát triển

```sh
pnpm --filter @achoo254/tunelo-agent test        # vitest, tối đa 2 worker
pnpm --filter @achoo254/tunelo-agent typecheck
bun build --compile --target=bun-darwin-arm64 apps/agent/src/cli.ts --outfile dist/tunelo
```

Thử tay luôn đặt cả `HOME` và `TUNELO_HOME` tạm (thêm `TUNELO_KEYSTORE=file` để không đụng Keychain/DPAPI thật). Chỉ `TUNELO_HOME`
thôi thì tunelo vẫn đọc và chuyển phiên của CLI 1.x ở `~/.tunelo` thật.

Test cần Bun (`test/tunnels/forward-under-bun.test.ts`, `test/stream-holders.test.ts`) chạy khi có `bun` trên PATH hoặc
`TUNELO_TEST_BUN`; CI dùng đúng Bun của bản phát hành (`.github/actions/setup-bun`). Job `typescript` chạy toàn bộ test agent trên Linux, gồm
`test/systemd-service.test.ts` (dịch vụ systemd qua host giả, không chạm systemd thật). Phần chỉ có trên hệ thật (DPAPI, junction,
`netstat`/`lsof`) ở `test/os-integration.test.ts`, CI chạy trên `windows-latest`.

Phát hành: xem đầu [`agent-release.yml`](../../.github/workflows/agent-release.yml) và
[`scripts/pin-release.ts`](scripts/pin-release.ts).
