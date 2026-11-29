# Pha 2: tunelo nối tunelo

Tier L · Phụ thuộc: pha 1

## Việc

<!-- Updated: Validation Session 1 - tách lõi client dùng chung; liệt kê nơi dùng danh sách tin cậy -->
- **Client ở máy A.** `@achoo254/chat-remote-protocol` đã chạy được trên Node (bắt tay `startHandshake({device, expectedMachineKey})`,
  `packages/remote-protocol/src/crypto/handshake.ts:98`, khung niêm phong). Phần nối, gửi/nhận theo id, ping, nối lại đang nằm ở
  web (`apps/web/src/machines/link/machine-link.ts`). **Tách lõi không phụ thuộc trình duyệt sang gói dùng chung** (web và agent
  cùng dùng; web giữ nguyên API), dùng khoá máy làm khoá tĩnh, kiểm khoá B bằng `ListSiblingMachines`. Một kết nối mỗi máy đích,
  mở khi có lời gọi, đóng sau 60 s rảnh. [UNVERIFIED] khoá máy trong keystore của agent đưa được vào `startHandshake` dưới dạng
  `KeyPair` (kiểm đầu pha).
- **Máy B nhận.** `device-trust.ts` nhận thêm danh sách `trusted_machines`; kết nối mang nhãn "từ máy <tên>". Nơi phải sửa theo
  danh sách tin cậy (không tính test): `apps/agent/src/config.ts` (lưu ra đĩa, thêm danh sách máy riêng), `online.ts` (đọc
  heartbeat), `machine-api.ts`, `machine.ts`, `control-socket.ts`, `commands/status.ts` (đếm thiết bị: không đếm máy, hiện riêng),
  `commands/logout.ts` (xoá cả danh sách máy), và phía nhận bắt tay `acceptHello` (`handshake.ts:174`). Test kèm:
  `test/support/trusted-devices.ts`, `online.test.ts`, `machine-api.test.ts`, `connection.test.ts`, `control-socket.test.ts`,
  `commands/logout.test.ts`, `terminal-agent.test.ts`. Với kết nối kiểu máy, B từ chối:
  `ThreadRespond`, `ThreadSetPermissionMode`, `Consent.trust_project`, mọi lệnh thu hồi/quản trị, và terminal tương tác. Cho phép:
  `MachineInfoRequest`, `ThreadList`, `ThreadSubscribe`/`ThreadFetchFull`, `ThreadCreate`, `ThreadSend`, `ThreadInterrupt`, và
  `Exec*` của pha 3.
- Nhật ký đồng ý trên B ghi mỗi lần mở kết nối từ máy và mỗi lệnh ghi (máy nguồn, phiên, hash lệnh; không ghi đầu ra).

## Kiểm

- Test agent: bắt tay máy ↔ máy với khoá đúng/sai; khung bị từ chối trả lỗi rõ; công tắc tắt thì cắt kết nối.
- Thử thật trên hai máy dev trước khi sang pha 3 (PC ↔ Mac), qua relay, không Tailscale.

## Rủi ro

- Tách `machine-link.ts` đụng web: giữ API cũ, chỉ dời lõi; test web hiện có phải xanh nguyên.
