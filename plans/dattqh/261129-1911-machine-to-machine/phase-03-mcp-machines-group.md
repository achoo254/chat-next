# Pha 3: nhóm MCP `machines`

Tier L · Phụ thuộc: pha 2

## Tool (khai trong `apps/agent/src/mcp/groups.ts`)

Đọc (không cần thẻ duyệt):

- `machines_list`: máy anh em, OS, trực tuyến, B có nhận máy khác không, `remote-exec` bật không.
- `machine_threads`: phiên AI trên B (thư mục, trạng thái, lần hoạt động cuối).
- `machine_thread_read`: N mục cuối của một phiên trên B (chữ, thẻ tool tóm tắt), qua `ThreadFetchFull`/`ThreadEarlier`.

Ghi (đúng luật tool ghi hiện có ở `write-approvals.ts`: thẻ duyệt trên thiết bị, lần cấp gắn vé + tool + hash tham số;
`bypassPermissions` ở A chạy không cần thẻ):

- `machine_thread_start`: mở phiên AI trên B trong một thư mục đã tin của B, gửi tin đầu.
- `machine_thread_send`: gửi tin vào phiên có sẵn; `machine_thread_interrupt`: dừng lượt đang chạy.
- `machine_exec`: chạy một lệnh shell trên B, trả `exit`, stdout, stderr (cắt), thời gian.

## Khung `Exec*` mới trên B (`proto/remote/v1/remote.proto`)

- `ExecRequest {command, cwd?, timeout_ms}` (mặc định 120 000, tối đa 600 000; đầu ra mỗi luồng tối đa 256 KiB, cắt phần giữa) → `ExecResult {exit_code, stdout, stderr, truncated, duration_ms}`.
<!-- Updated: Validation Session 1 - login shell; Windows job object -->
- Chạy bằng **login shell** của user B (`zsh -lc` / `bash -lc`; Windows `powershell -NoProfile -Command`) ở thư mục home (hoặc
  `cwd`), không PTY, stdin đóng, để giống gõ qua ssh. Hết giờ: macOS/Linux kill cả process group; Windows chạy lệnh trong một
  **job object** và đóng job để dừng cả cây tiến trình. Một máy chạy tối đa 2 lệnh cùng lúc.
- Chỉ khi `tunelo config remote-exec on` (terminal thật + `yes`, lưu như `mcp-local-writes.json`, ghi nhật ký đồng ý). Tắt thì
  trả lỗi có hướng dẫn bật.
- Thẻ duyệt ở A hiện: máy đích, thư mục, lệnh đầy đủ (cắt 4000 ký tự có ghi rõ).

## Kiểm

- Test agent: tool ghi không có lần cấp bị từ chối (có vé, không vé); ở `bypassPermissions` chạy không cần lần cấp; `remote-exec` tắt bị từ chối; timeout
  giết đúng nhóm tiến trình (cả tiến trình con, kiểm trên Windows ở CI hoặc PC); đầu ra lớn bị cắt đúng; redaction (`mcp/redact.ts`) chạy trên đầu ra.
- Prompt injection: tin từ B đọc về A không tự kích hoạt tool ghi (đã có thẻ duyệt chặn) — test hồi quy.
