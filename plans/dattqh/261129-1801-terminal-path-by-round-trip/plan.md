# Terminal chọn đường theo độ trễ đo được

Trạng thái: đang làm · Tier S (web: `terminal-link.ts` + copy 3 ngôn ngữ; đặc tả `docs/terminal-wire.md`)

## Vì sao

Terminal luôn giữ đường thẳng (WebRTC) khi nó mở được. Giữa hai máy ở hai nhà mạng khác nhau, đường thẳng đo được
~112 ms khứ hồi, còn đi qua relay chỉ ~60 ms (mỗi máy ~30 ms tới máy chủ relay). Làm chéo máy (PC ↔ Mac, cả hai chiều)
nên chậm hơn đi relay.

## Làm gì

- Khi đường thẳng đang dùng, client đo cùng lúc:
  - đường thẳng: `Ping`/`Pong` của terminal trên data channel (mỗi 500 ms, đã có);
  - relay: `ping` E2E trên kết nối terminal (carrier), mỗi giây, đi relay tới agent của máy.
- Đủ 3 mẫu mỗi bên: khứ hồi nhỏ nhất của đường thẳng lớn hơn của relay quá 20 ms thì bỏ đường thẳng (`END`, lý do `slower`),
  terminal đi relay như khi đường thẳng rớt. Không đổi gì ở agent hay daemon.
- Thử lại đường thẳng theo lịch sẵn có (15 s, 30 s, 1, 2, 5 phút); lần mở lại vì bị chậm không đặt lại lịch, nên nó giãn dần tới 5 phút.
- Ghi chú dưới terminal nói đúng lý do: đường thẳng chậm hơn relay, trang sẽ đo lại.

## Không làm

- Không đổi giao thức, agent, daemon; không thêm công tắc cho người dùng.

## Nghiệm thu

- Test: đường thẳng chậm hơn relay quá ngưỡng thì chuyển relay, không mất hay lặp byte, lý do `slower`; đường thẳng nhanh thì giữ.
- Lint, typecheck, test gói web xanh; CI xanh; deploy prod.
- Đo lại trên prod: PC → terminal Mac và Mac → terminal PC, so độ trễ tiếng vọng phím trước và sau.
