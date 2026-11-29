# Pha 2: tunelo nối tunelo

Tier L · Phụ thuộc: pha 1

## Việc

- **Client ở máy A.** `@achoo254/chat-remote-protocol` đã chạy được trên Node (bắt tay, khung niêm phong). Phần nối, gửi/nhận theo
  id, ping, nối lại đang nằm ở web (`apps/web/src/machines/link/machine-link.ts`). Tách lõi không phụ thuộc trình duyệt sang gói
  dùng chung (hoặc viết client tối giản trong `apps/agent/src/peers/`), dùng khoá máy làm khoá tĩnh, kiểm khoá B bằng danh sách
  máy anh em của pha 1. Một kết nối mỗi máy đích, mở khi có lời gọi, đóng sau 60 s rảnh.
- **Máy B nhận.** `device-trust.ts` nhận mục `kind = MACHINE`; kết nối mang nhãn "từ máy <tên>". Với kết nối kiểu máy, B từ chối:
  `ThreadRespond`, `ThreadSetPermissionMode`, `Consent.trust_project`, mọi lệnh thu hồi/quản trị, và terminal tương tác. Cho phép:
  `MachineInfoRequest`, `ThreadList`, `ThreadSubscribe`/`ThreadFetchFull`, `ThreadCreate`, `ThreadSend`, `ThreadInterrupt`, và
  `Exec*` của pha 3.
- Nhật ký đồng ý trên B ghi mỗi lần mở kết nối từ máy và mỗi lệnh ghi (máy nguồn, phiên, hash lệnh; không ghi đầu ra).

## Kiểm

- Test agent: bắt tay máy ↔ máy với khoá đúng/sai; khung bị từ chối trả lỗi rõ; công tắc tắt thì cắt kết nối.
- Thử thật trên hai máy dev trước khi sang pha 3 (PC ↔ Mac), qua relay, không Tailscale.

## Rủi ro

- Tách `machine-link.ts` đụng web: giữ API cũ, chỉ dời lõi; test web hiện có phải xanh nguyên.
