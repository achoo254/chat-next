# Máy → máy qua tunelo: AI trên máy này làm việc trên máy kia

Trạng thái: chờ duyệt · Tier tổng: L (server Chat, tunelo, web, proto; đổi hợp đồng giữa các bên)

## Vì sao

Hôm nay Claude trên PC vào Mac bằng `ssh mac` qua Tailscale. Người dùng muốn bỏ Tailscale và chỉ dùng tunelo. tunelo hiện chỉ
cho **thiết bị → máy** (trình duyệt, app điều khiển một máy, ADR 0013). Chưa có **máy → máy**: MCP `tunelo` trong phiên claude
không có tool nào chạm tới máy khác của cùng tài khoản.

## Kết quả mong muốn

Trong một phiên claude do tunelo mở trên máy A, claude:

1. thấy các máy khác của tài khoản và trạng thái của chúng;
2. giao việc cho AI trên máy B (mở phiên, gửi tin, đọc kết quả) — cách chính cho việc dài: build iOS, cập nhật brew, điều tra log;
3. chạy một lệnh shell ngắn trên máy B và nhận đầu ra — thay `ssh mac <lệnh>` cho việc kiểm nhanh.

Mọi lời gọi đi qua relay có mã hoá đầu cuối như thiết bị hiện nay. Không mở cổng nào ra Internet.

## Ranh giới an toàn (đề xuất, chờ chốt ở "Câu hỏi")

- Máy B **mặc định không nhận** máy khác. Chủ bật từng máy trên web (Quản lý máy › máy B › "Nhận việc từ máy khác của tôi"),
  có ghi nhật ký đồng ý và push như khi có thiết bị mới.
- Chạy lệnh shell (mục 3) là bậc riêng, tắt mặc định, chỉ bật bằng `tunelo config remote-exec on` **trong terminal của chính máy
  B** (giống `mcp-local-writes`: cần terminal thật và gõ `yes`).
- Phía A: mọi tool ghi máy → máy cần thẻ duyệt trên thiết bị, kể cả khi phiên A ở `bypassPermissions` (khác tool ghi hiện có).
- Phía B: AI trên B vẫn chạy theo chế độ quyền của chính B; câu hỏi duyệt của B về thiết bị của người dùng như hôm nay. Máy A
  **không** trả lời hộ được (`ThreadRespond`, đổi chế độ quyền bị từ chối với kết nối từ máy).
- Không có tool chép file và không có shell tương tác (PTY) trong đợt này.

## Pha

| Pha | Việc | Tier | File |
|---|---|---|---|
| 1 | ADR 0032 và hợp đồng: khoá máy anh em làm "thiết bị" kiểu máy, công tắc trên server, proto | M | [phase-01](phase-01-adr-and-contract.md) |
| 2 | Client E2E chạy trong tunelo (máy A nối máy B), máy B nhận khoá máy | L | [phase-02](phase-02-agent-link-and-trust.md) |
| 3 | Nhóm MCP `machines`: tool đọc, giao việc, chạy lệnh (khung `Exec*` mới trên B) | L | [phase-03](phase-03-mcp-machines-group.md) |
| 4 | Web: công tắc, nhật ký, thẻ duyệt, danh sách thiết bị hiện kết nối từ máy | M | [phase-04](phase-04-web.md) |
| 5 | Phát hành theo thứ tự, nghiệm thu PC ↔ Mac, rồi mới tính bỏ Tailscale | S | [phase-05](phase-05-release-and-acceptance.md) |

Phụ thuộc: 1 → 2 → 3; 4 làm song song với 3 sau khi 1 xong; 5 cuối.

## Nghiệm thu

- Từ phiên claude trên PC (không dùng ssh, Tailscale tắt): liệt kê máy; chạy `tunelo status`, `tail -n 20 ~/.config/tunelo/agent.log`,
  `ifconfig`, `traceroute` trên Mac và nhận đầu ra; giao cho AI trên Mac "kiểm dung lượng đĩa và báo lại" và đọc được câu trả lời.
- Chiều ngược lại Mac → PC làm được như trên.
- Máy B chưa bật công tắc: mọi lời gọi bị từ chối, lý do rõ. Tắt công tắc khi đang nối: kết nối bị cắt trong một heartbeat.
- Không có thẻ duyệt trên thiết bị thì tool ghi không chạy (kể cả `bypassPermissions` ở A; kể cả Bash trong phiên A cầm vé).
- `remote-exec` tắt: lệnh shell bị từ chối dù công tắc web bật.
- Lint, typecheck, test các gói liên quan xanh; CI xanh; deploy theo thứ tự ở pha 5.

## Không làm

- Chép file, rsync, shell tương tác, chuyển cổng tuỳ ý.
- Gỡ Tailscale: chỉ làm sau nghiệm thu, và hỏi người dùng trước.

## Câu hỏi chờ chốt

1. Lệnh shell (mục 3) có làm trong đợt này không, hay chỉ giao việc cho AI trên máy kia? Đề xuất: **có**, vì thay được `ssh mac`
   cho việc kiểm nhanh; giao việc cho AI chậm hơn nhiều với lệnh một dòng.
2. Thẻ duyệt cho mỗi lời gọi ghi ở A, kể cả `bypassPermissions`? Đề xuất: **có**, có nút "cho phép máy B trong phiên này" cho
   lệnh chỉ đọc (danh sách lệnh đọc định sẵn), còn lại duyệt từng lần.
3. Giới hạn lệnh shell: thời gian tối đa và cỡ đầu ra. Đề xuất: 120 s mặc định, tối đa 10 phút; đầu ra 256 KiB, cắt phần giữa.
