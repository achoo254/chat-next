# STUN trên máy chủ dùng chung

Dịch vụ `stun-responder` (mã ở [`apps/stun`](../../apps/stun)) trả lời yêu cầu STUN Binding trên UDP 3478 để trình duyệt và `tunelo-term-host` biết địa chỉ công khai của mình
(ứng viên `srflx` của ICE). Địa chỉ dùng: `stun:tunnel.hoandat.com:3478`, trùng mặc định `DEFAULT_STUN` của `apps/term-host/src/nic.rs`. `tunnel.hoandat.com` là bản ghi DNS-only
trỏ thẳng vào máy chủ gốc nên không cần đổi DNS.

Phạm vi cố ý hẹp: chỉ Binding, trả đúng một thuộc tính XOR-MAPPED-ADDRESS; không TURN, không xác thực, không trả lỗi, không lưu gì. Gói không hợp lệ bị bỏ im lặng.
Mỗi địa chỉ nguồn được trả tối đa 20 lần mỗi giây; bảng theo dõi nguồn có trần 65 536 mục (vài MB) nên luồng giả mạo nguồn không làm phình bộ nhớ.
Chỉ dùng thư viện chuẩn của Rust; binary tĩnh musl khoảng 350 KB.

## Thành phần trên máy chủ

| Thứ | Chi tiết |
|---|---|
| Người dùng `stun` | Người dùng hệ thống, không home, shell `nologin` |
| `/usr/local/bin/stun-responder` | root:root 755 |
| `/etc/systemd/system/stun-responder.service` | Chạy dưới `stun`, nghe `0.0.0.0:3478/udp`, sandbox systemd (không capability, `ProtectSystem=strict`, `MemoryMax=32M`, `TasksMax=4`) |
| Log | journald, `journalctl -u stun-responder`: một dòng khi khởi động, một dòng tổng kết mỗi giờ (số đã trả lời, bị giới hạn, bị bỏ) |

Tường lửa: script **không đổi gì**, chỉ in trạng thái (firewalld, chính sách INPUT của iptables, luật nào nhắc tới UDP hoặc 3478). Dịch vụ chỉ nhận được gói từ Internet khi
tường lửa máy chủ và nhà cung cấp để UDP 3478 đi vào.

## Triển khai

**Bình thường: chạy workflow `stun-deploy`** (`gh workflow run stun-deploy.yml`, rồi `gh run watch`). Đây là ngoại lệ duy
nhất của quy tắc deploy mỗi lần push (`docs/deploy-standard.md` của workspace `hoandat-app`), vì stun ít đổi và không có
app phía sau. Workflow build binary musl x86_64 trên CI, upload bằng user `chat-deploy` vào
`/opt/chat/incoming/stun-<id>` rồi chạy `sudo /usr/local/sbin/stun-activate-incoming <id>`
([`activate-incoming.sh`](activate-incoming.sh): `flock` trên `/run/stun-activate.lock`, kiểm bundle, chạy thử
`--version` trong một unit tạm của `systemd-run` (user động, không mạng, không ghi được gì, tối đa 10 giây; không bao giờ
bằng root), giữ binary đang chạy thành `/usr/local/bin/stun-responder.prev`, cài binary mới, `restart`, chờ dịch vụ
`active` và giữ UDP 3478 (không lên thì tự cài lại `.prev` và khởi động lại), rồi in trạng thái dịch vụ, cổng, tường lửa
và `free -m` trước/sau). Từ chối nếu UDP 3478 đã bị chương trình khác giữ, nếu bản upload quá 256 MiB hoặc chép quá
300 giây, hoặc có symlink, hard link hay file đặc biệt.

Bản upload **không đổi được máy chủ**: không file nào của bản upload chạy bằng root; user `stun`, unit systemd và chính
lệnh `stun-activate-incoming` chỉ cài bằng [`install-on-server.sh`](install-on-server.sh) từ máy dev qua SSH admin.
Activate chỉ so sánh: unit của bundle khác bản đang cài thì in cảnh báo và vẫn cài binary. Lý do: khoá deploy nằm trên
GitHub; nếu lộ, bản upload không được là đường lên root. Đổi unit hay `activate-incoming.sh` thì sau khi push chạy bước
cài admin, rồi mới chạy workflow:

```bash
SSH_TARGET=<user>@<SERVER_65_IP> SSH_OPTS="-i <key> -p <SSH_PORT> -o IdentitiesOnly=yes" bash infra/stun/deploy.sh --setup-only
```

Bước đó (chạy lại an toàn) tạo user `stun` nếu chưa có, cài unit khi đổi (`daemon-reload`, `enable`, dịch vụ đang chạy thì
khởi động lại), cài `activate-incoming.sh` thành `/usr/local/sbin/stun-activate-incoming`; sudoers của `chat-deploy` có
sẵn dòng cho lệnh đó (`infra/chat/setup-deploy-user.sh`).

**Dự phòng khi CI hỏng:** chạy trên máy dev (không build trên máy chủ). Script từ chối cây chưa sạch và commit chưa lên
`origin/main`, chạy bước cài admin như trên, upload bằng user `chat-deploy` (root không ghi vào `/opt/chat/incoming`) rồi gọi `stun-activate-incoming` qua sudo của user đó, như workflow. Activate chép bản upload (đọc bằng `chat-deploy`) vào thư mục `mktemp -d` chỉ root vào được dưới `/opt` (không phải `/tmp`), `chmod` và kiểm trên bản chép đó. Cần `cargo` có target `x86_64-unknown-linux-musl` (hoặc `aarch64-…` theo máy chủ) và, ngoài Linux, `cargo-zigbuild` + `zig`.

```bash
SSH_TARGET=<user>@<SERVER_65_IP> SSH_OPTS="-i <key> -p <SSH_PORT> -o IdentitiesOnly=yes" bash infra/stun/deploy.sh
# hoặc qua công cụ SSH của lab (lệnh từ xa là đối số cuối, stdin được chuyển tiếp):
REMOTE_SHELL="<đường dẫn>/lab-ssh.sh 65" bash infra/stun/deploy.sh
```

Script hỏi kiến trúc máy chủ (`uname -m`), build vào thư mục tạm (đặt `TMPDIR` để chọn chỗ, xoá khi xong), rồi gửi binary
và unit qua một phiên SSH cho `stun-activate-incoming`. Chạy lại an toàn (chỉ khởi động lại chính dịch vụ này).
`STUN_BIN=<binary linux có sẵn>` để bỏ bước build.

## Kiểm tra

```bash
python3 infra/stun/stun-probe.py                       # mặc định tunnel.hoandat.com:3478, 8 yêu cầu
python3 infra/stun/stun-probe.py 127.0.0.1:3478 --count 3
```

In địa chỉ được ánh xạ và thời gian khứ hồi từng yêu cầu. Địa chỉ in ra phải trùng địa chỉ công khai mà một dịch vụ HTTPS bên ngoài thấy từ cùng máy.

## Quay lui

Về binary trước (bản mà lần cài gần nhất đã thay):

```bash
install -o root -g root -m 755 /usr/local/bin/stun-responder.prev /usr/local/bin/stun-responder.new
mv -f /usr/local/bin/stun-responder.new /usr/local/bin/stun-responder
systemctl restart stun-responder
```

Gỡ hẳn:

```bash
systemctl disable --now stun-responder
rm -f /usr/local/bin/stun-responder /usr/local/bin/stun-responder.prev /etc/systemd/system/stun-responder.service
systemctl daemon-reload
userdel stun   # tuỳ chọn
```

Không có bản ghi DNS hay luật tường lửa nào cần hoàn tác.
