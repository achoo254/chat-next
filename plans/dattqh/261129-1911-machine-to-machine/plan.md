# Máy → máy qua tunelo: AI trên máy này làm việc trên máy kia

Trạng thái: đã chốt 29/11/2026, chờ làm · Tier tổng: L (server Chat, tunelo, web, proto; đổi hợp đồng giữa các bên)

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

## Ranh giới an toàn (chốt 29/11/2026)

- Máy B **mặc định không nhận** máy khác. Chủ bật từng máy trên web (Quản lý máy › máy B › "Nhận việc từ máy khác của tôi"),
  có ghi nhật ký đồng ý và push như khi có thiết bị mới.
- Chạy lệnh shell (mục 3) là bậc riêng, tắt mặc định, chỉ bật bằng `tunelo config remote-exec on` **trong terminal của chính máy
  B** (giống `mcp-local-writes`: cần terminal thật và gõ `yes`).
- Phía A: tool ghi máy → máy theo đúng luật tool ghi hiện có của tunelo: thẻ duyệt trên thiết bị ở default, acceptEdits, plan,
  auto; phiên A ở `bypassPermissions` thì chạy không cần thẻ (người dùng chốt: chủ máy đã chấp nhận rủi ro khi đặt chế độ đó).
- Phía B: AI trên B vẫn chạy theo chế độ quyền của chính B; câu hỏi duyệt của B về thiết bị của người dùng như hôm nay. Máy A
  **không** trả lời hộ được (`ThreadRespond`, đổi chế độ quyền bị từ chối với kết nối từ máy).
- Không có tool chép file và không có shell tương tác (PTY) trong đợt này.

## Pha

| Pha | Việc | Tier | File |
|---|---|---|---|
| 1 | ADR 0032 và hợp đồng: danh sách khoá máy riêng trong heartbeat, `ListSiblingMachines`, công tắc trên server, proto | M | [phase-01](phase-01-adr-and-contract.md) |
| 2 | Client E2E chạy trong tunelo (máy A nối máy B), máy B nhận khoá máy | L | [phase-02](phase-02-agent-link-and-trust.md) |
| 3 | Nhóm MCP `machines`: tool đọc, giao việc, chạy lệnh (khung `Exec*` mới trên B) | L | [phase-03](phase-03-mcp-machines-group.md) |
| 4 | Web: công tắc, nhật ký, thẻ duyệt, danh sách thiết bị hiện kết nối từ máy | M | [phase-04](phase-04-web.md) |
| 5 | Phát hành theo thứ tự, nghiệm thu PC ↔ Mac, rồi mới tính bỏ Tailscale | S | [phase-05](phase-05-release-and-acceptance.md) |

Phụ thuộc: 1 → 2 → 3; 4 làm song song với 3 sau khi 1 xong; 5 cuối.

## Nghiệm thu

- Từ phiên claude trên PC (không dùng ssh, Tailscale tắt): liệt kê máy; chạy `tunelo status`, `tail -n 20 ~/.config/tunelo/agent.log`,
  `ifconfig`, `traceroute` trên Mac và nhận đầu ra; giao cho AI trên Mac "kiểm dung lượng đĩa và báo lại" và đọc được câu trả lời.
- Chiều ngược lại Mac → PC làm được như trên.
- Máy B chưa bật công tắc: mọi lời gọi bị từ chối, lý do rõ. Tắt công tắc khi đang nối: kết nối bị cắt trong một heartbeat (≤ 60 s).
- Máy B chạy tunelo cũ: không nhận máy nào (không coi khoá máy là thiết bị).
- Ngoài `bypassPermissions`, không có thẻ duyệt trên thiết bị thì tool ghi không chạy (kể cả Bash trong phiên A cầm vé);
  ở `bypassPermissions` thì chạy ngay.
- `remote-exec` tắt: lệnh shell bị từ chối dù công tắc web bật.
- Lint, typecheck, test các gói liên quan xanh; CI xanh; deploy theo thứ tự ở pha 5.

## Không làm

- Chép file, rsync, shell tương tác, chuyển cổng tuỳ ý.
- Gỡ Tailscale: chỉ làm sau nghiệm thu, và hỏi người dùng trước.

## Quyết định (người dùng chốt 29/11/2026)

1. Làm lệnh shell (mục 3) trong đợt này.
2. Không thêm thẻ duyệt riêng cho máy → máy: theo luật tool ghi hiện có, `bypassPermissions` ở A không cần duyệt. Không làm nút
   "cho phép máy B trong phiên này".
3. Lệnh shell: 120 s mặc định, tối đa 10 phút; đầu ra tối đa 256 KiB, dài hơn thì cắt phần giữa.

## Validation Log

### Session 1 — 2026-11-29
**Trigger:** `ak-plan validate` theo yêu cầu người dùng; người dùng giao cố vấn quyết thay. Cố vấn trong phiên (tunelo-advisor)
không kết nối được, nên hỏi Jev (TypeSafe, `jev-latest`) bằng một lời gọi, chỉ gửi tóm tắt trừu tượng.
**Questions asked:** 5

#### Verification Results
- **Tier:** Full (5 pha)
- **Claims checked:** 21
- **Verified:** 17 | **Failed:** 3 | **Unverified:** 1

Failures (đã sửa trong plan):
1. [Fact Checker] Pha 1 giả định agent có thể gọi `ListMachines`: sai, RPC này đòi phiên người dùng
   (`server/internal/rpc/machines_service.go:61`). Agent xác thực ở machine API bằng bí mật máy
   (`server/internal/machineapi/machineapi.go`) ⇒ thêm `ListSiblingMachines` ở đó.
2. [Contract Verifier] Pha 2 chỉ nêu `device-trust.ts`; danh sách tin cậy còn được dùng ở 8 nơi khác (config, online, machine-api,
   machine, control-socket, status, logout, `acceptHello`) và 7 file test ⇒ liệt kê trong pha 2.
3. [Flow Tracer] "Cắt trong một heartbeat" chưa nêu độ trễ: heartbeat 60 s (`apps/agent/src/online.ts:38`) ⇒ ghi ≤ 60 s.

Unverified: khoá máy trong keystore của agent đưa vào `startHandshake` dưới dạng `KeyPair` — kiểm đầu pha 2.

Đã kiểm đúng (rút gọn): `remote-protocol` chạy trên Node; `machine-link.ts`, `device-trust.ts`, `mcp/groups.ts`,
`write-approvals.ts`, `redact.ts`, `local-writes.ts`, `keyproof.go` tồn tại; `HeartbeatRequest.agent_version` có; `Machine` có
`public_key`, `tunnel_url`; khung `ThreadFetchFull`, `ThreadEarlier`, `ThreadRespond`, `ThreadSetPermissionMode`, `ThreadCreate`,
`ThreadSend`, `ThreadInterrupt`, `MachineInfoRequest`, `Consent` có trong `remote.proto`; PATH của dịch vụ launchd đã có
`/opt/homebrew/bin` (`apps/agent/src/service.ts:83`).

#### Questions & Answers

1. **[Risk]** Đưa khoá máy anh em cho B qua heartbeat thế nào để tunelo cũ không coi là thiết bị đầy quyền?
   - Options: Trường lặp mới riêng cho khoá máy (bản cũ tự bỏ qua) | Thêm `kind` vào mục thiết bị, chỉ gửi khi agent đủ mới
   - **Answer:** Trường riêng (Jev p = 0,93, độ tin 0,86)
   - **Rationale:** an toàn theo cấu trúc, không dựa vào việc xét phiên bản.
2. **[Architecture]** Máy A lấy danh sách máy anh em bằng cách nào?
   - Options: RPC mới ở machine API (bí mật máy), gọi khi cần | Gắn vào mỗi phản hồi heartbeat, nhớ tạm (cũ tới 60 s)
   - **Answer:** RPC mới (p = 0,91, độ tin 0,82)
   - **Rationale:** dữ liệu mới khi cần, heartbeat không phình.
3. **[Architecture]** Client của kết nối mã hoá ở máy A đặt ở đâu?
   - Options: Tách lõi không phụ thuộc trình duyệt của client web sang gói dùng chung | Viết client tối giản riêng trong agent
   - **Answer:** Tách lõi dùng chung (p = 0,86, độ tin 0,72)
   - **Rationale:** một bản cài đặt giao thức nối, tránh hai bản lệch nhau.
4. **[Assumptions]** B chạy lệnh shell thế nào cho giống gõ qua ssh?
   - Options: Login shell của user (zsh -lc / bash -lc; PowerShell -NoProfile) ở home | Shell thường với env của dịch vụ
   - **Answer:** Login shell (p = 0,85, độ tin 0,70)
   - **Rationale:** cùng PATH, alias, biến như phiên ssh.
5. **[Risk]** Hết giờ thì dừng lệnh trên Windows thế nào?
   - Options: Chạy trong job object, đóng job | `taskkill /T /F` theo pid gốc
   - **Answer:** Job object (p = 0,91, độ tin 0,82)
   - **Rationale:** dừng chắc cả cây tiến trình, kể cả tiến trình con đã tách khỏi cha.

#### Confirmed Decisions
- Khoá máy: trường `trusted_machines` riêng — tunelo cũ an toàn mà không xét phiên bản.
- Danh sách máy anh em: `ListSiblingMachines` ở machine API.
- Client: tách lõi `machine-link.ts` sang gói dùng chung.
- Lệnh shell: login shell; Windows dùng job object.

#### Impact on Phases
- Pha 1: proto (`trusted_machines`, `ListSiblingMachines`), tương thích, lui lại.
- Pha 2: tách lõi client; danh sách nơi dùng danh sách tin cậy; mục UNVERIFIED về khoá máy.
- Pha 3: login shell, job object, test cây tiến trình.

### Whole-Plan Consistency Sweep
- Files reread: plan.md, phase-01-adr-and-contract.md, phase-02-agent-link-and-trust.md, phase-03-mcp-machines-group.md,
  phase-04-web.md, phase-05-release-and-acceptance.md
- Decision deltas checked: 5
- Reconciled stale references: 4 (bảng pha của plan.md; nghiệm thu ≤ 60 s; nghiệm thu tunelo cũ; pha 5 bỏ câu "chỉ kèm khoá máy cho tunelo đủ mới")
- Unresolved contradictions: 0
