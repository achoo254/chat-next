# Pha 5: phát hành và nghiệm thu

Tier S · Phụ thuộc: pha 1–4

## Thứ tự (đổi hợp đồng giữa các bên)

1. Server Chat (proto, migration, RPC, heartbeat) — `trusted_machines` là trường riêng nên tunelo cũ không bị ảnh hưởng.
2. Phát hành tunelo (tag `tunelo-v*`), cập nhật PC và Mac bằng `tunelo update`.
3. Web Chat.

Mỗi bước: CI xanh (`tools/ci-status.sh`), deploy (`tools/deploy-prod.sh`), kiểm trên prod rồi mới sang bước sau.

## Nghiệm thu

Theo mục "Nghiệm thu" của `plan.md`, làm từ phiên claude trên PC và trên Mac, với Tailscale đã **dừng** tạm (không gỡ) để chắc không
lệnh nào đi đường cũ. Ghi số và kết quả vào báo cáo của plan.

## Sau nghiệm thu

- Hỏi người dùng có gỡ hẳn Tailscale không. Nếu có: cập nhật skill/memory đang dùng `ssh mac` (build iOS, vận hành Mac) sang tool
  `machine_*`, rồi mới gỡ.
