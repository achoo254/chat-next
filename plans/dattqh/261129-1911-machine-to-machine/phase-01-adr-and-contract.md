# Pha 1: ADR 0032 và hợp đồng

Tier M · Phụ thuộc: không

## Bối cảnh

Máy chỉ nhận bắt tay Noise KK của khoá trong `HeartbeatResponse.trusted_devices` (khoá thiết bị sống của chủ, ADR 0013 "Tài khoản
là gốc tin cậy"). Máy đã có khoá tĩnh X25519 của nó, đã chứng minh sở hữu với server lúc `RegisterMachine` (`keyproof`). Dùng chính
khoá đó làm danh tính khi máy A nối máy B: không thêm khoá, không thêm bước đăng ký.

## Việc

- Viết `docs/adr/0032-machine-to-machine.md`: danh tính (khoá máy A), gốc tin cậy (server liệt kê khoá máy anh em chỉ khi B bật),
  ranh giới an toàn của plan, rủi ro (chiếm phiên claude ở A ⇒ chạm tới B; giảm bằng thẻ duyệt và `remote-exec` bật tại chỗ).
- `proto/app/v1/machines.proto`:
  - `TrustedDevice` thêm `kind` (`DEVICE` mặc định, `MACHINE`) và `machine_id`.
  - `Machine` thêm `accepts_machines` (công tắc) — web đọc, chủ đổi qua RPC mới `SetMachineAcceptsMachines`.
  - Agent lấy danh sách máy anh em (id, tên, OS, khoá công khai, địa chỉ tunnel, trực tuyến) bằng RPC đọc cho token máy; kiểm
    `ListMachines` có nhận token `tunelo-agent` không, không thì thêm `ListSiblingMachines`.
- Server: cột `accepts_machines` (migration, mặc định false), RPC đổi công tắc ghi nhật ký và bắn push; heartbeat của B kèm khoá
  các máy khác (chưa thu hồi) của chủ khi B bật; tắt thì không kèm, máy B cắt kết nối kiểu máy ở heartbeat kế tiếp.
- `pnpm` sinh lại mã proto (TS và Go).

## Kiểm

- Test Go: heartbeat có/không có khoá máy theo công tắc; máy bị thu hồi không xuất hiện; RPC đổi công tắc chỉ chủ gọi được.
- Tương thích: tunelo cũ bỏ qua trường lạ, vẫn coi mọi mục là thiết bị ⇒ **server chỉ kèm khoá máy khi B báo phiên bản tunelo đủ
  mới** (trường version trong heartbeat), để B cũ không nhận nhầm máy khác như thiết bị đầy quyền.

## Rủi ro và lui lại

- Rủi ro chính ở trên (B cũ). Lui lại: tắt công tắc toàn cục bằng env server, không cần sửa DB.
