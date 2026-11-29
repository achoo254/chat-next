# Pha 3: nhóm MCP `machines`

Tier L · Phụ thuộc: pha 2

## Tool (khai trong `apps/agent/src/mcp/groups.ts`)

Đọc (không cần thẻ duyệt):

- `machines_list`: máy anh em, OS, trực tuyến, B có nhận máy khác không, `remote-exec` bật không.
- `machine_threads`: phiên AI trên B (thư mục, trạng thái, lần hoạt động cuối).
- `machine_thread_read`: N mục cuối của một phiên trên B (chữ, thẻ tool tóm tắt), qua `ThreadFetchFull`/`ThreadEarlier`.

Ghi (thẻ duyệt trên thiết bị, kể cả `bypassPermissions` ở A; lần cấp gắn vé + tool + hash tham số như `write-approvals.ts`):

- `machine_thread_start`: mở phiên AI trên B trong một thư mục đã tin của B, gửi tin đầu.
- `machine_thread_send`: gửi tin vào phiên có sẵn; `machine_thread_interrupt`: dừng lượt đang chạy.
- `machine_exec`: chạy một lệnh shell trên B, trả `exit`, stdout, stderr (cắt), thời gian.

## Khung `Exec*` mới trên B (`proto/remote/v1/remote.proto`)

- `ExecRequest {command, cwd?, timeout_ms}` → `ExecResult {exit_code, stdout, stderr, truncated, duration_ms}`.
- Chạy bằng shell mặc định của user B (zsh/bash/PowerShell), không PTY, stdin đóng, env của dịch vụ tunelo. Hết giờ thì kill cả
  nhóm tiến trình. Một máy chạy tối đa 2 lệnh cùng lúc.
- Chỉ khi `tunelo config remote-exec on` (terminal thật + `yes`, lưu như `mcp-local-writes.json`, ghi nhật ký đồng ý). Tắt thì
  trả lỗi có hướng dẫn bật.
- Thẻ duyệt ở A hiện: máy đích, thư mục, lệnh đầy đủ (cắt 4000 ký tự có ghi rõ).

## Kiểm

- Test agent: tool ghi không có lần cấp bị từ chối (có vé, không vé, `bypassPermissions`); `remote-exec` tắt bị từ chối; timeout
  giết đúng nhóm tiến trình; đầu ra lớn bị cắt đúng; redaction (`mcp/redact.ts`) chạy trên đầu ra.
- Prompt injection: tin từ B đọc về A không tự kích hoạt tool ghi (đã có thẻ duyệt chặn) — test hồi quy.
