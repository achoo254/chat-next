# Pha 1: ADR 0032 và hợp đồng

Tier M · Phụ thuộc: không

## Bối cảnh

Máy chỉ nhận bắt tay Noise KK của khoá trong `HeartbeatResponse.trusted_devices` (khoá thiết bị sống của chủ, ADR 0013 "Tài khoản
là gốc tin cậy"). Máy đã có khoá tĩnh X25519 của nó, đã chứng minh sở hữu với server lúc `RegisterMachine` (`keyproof`). Dùng chính
khoá đó làm danh tính khi máy A nối máy B: không thêm khoá, không thêm bước đăng ký.

## Việc

- Viết `docs/adr/0032-machine-to-machine.md`: danh tính (khoá máy A), gốc tin cậy (server liệt kê khoá máy anh em chỉ khi B bật),
  ranh giới an toàn của plan, rủi ro (chiếm phiên claude ở A ⇒ chạm tới B; giảm bằng thẻ duyệt và `remote-exec` bật tại chỗ).
<!-- Updated: Validation Session 1 - trường riêng cho khoá máy; RPC danh sách máy anh em ở machine API -->
- `proto/app/v1/machines.proto`:
  - `HeartbeatResponse` thêm trường lặp **mới, riêng** `trusted_machines` (`TrustedMachine {machine_id, public_key, name}`).
    Không thêm `kind` vào `TrustedDevice`: tunelo cũ bỏ qua trường lạ nên không bao giờ coi khoá máy là thiết bị đầy quyền,
    khỏi phải xét phiên bản agent.
  - `Machine` thêm `accepts_machines` (công tắc) — web đọc, chủ đổi qua RPC mới `SetMachineAcceptsMachines` (phiên người dùng).
  - `MachineAgentService` (`server/internal/machineapi/machineapi.go`, xác thực bằng bí mật máy) thêm `ListSiblingMachines`:
    id, tên, OS, khoá công khai, địa chỉ tunnel, lần thấy cuối, `accepts_machines`. Agent gọi khi tool cần, nhớ 30 s.
    `ListMachines` của web không dùng được: nó đòi phiên người dùng (`mustSession`, `server/internal/rpc/machines_service.go:61`).
- Server: cột `accepts_machines` (migration, mặc định false), RPC đổi công tắc ghi nhật ký và bắn push; heartbeat của B kèm
  `trusted_machines` (các máy khác chưa thu hồi của chủ) khi B bật; tắt thì danh sách rỗng, máy B cắt kết nối kiểu máy ở
  heartbeat kế tiếp (tối đa 60 s, `HEARTBEAT_MS` ở `apps/agent/src/online.ts:38`).
- `pnpm` sinh lại mã proto (TS và Go).

## Kiểm

- Test Go: heartbeat có/không có khoá máy theo công tắc; máy bị thu hồi không xuất hiện; RPC đổi công tắc chỉ chủ gọi được.
- Tương thích: tunelo cũ bỏ qua `trusted_machines` (trường lạ), `trusted_devices` không đổi ⇒ B cũ không nhận máy nào. Test
  giải mã phản hồi mới bằng proto cũ.
- `ListSiblingMachines`: chỉ trả máy cùng chủ, không trả chính máy gọi, không trả máy đã thu hồi; bí mật sai bị từ chối.

## Rủi ro và lui lại

- B cũ đã được chặn bằng trường riêng. Lui lại: tắt công tắc toàn cục bằng env server (heartbeat không kèm `trusted_machines`),
  không cần sửa DB.
