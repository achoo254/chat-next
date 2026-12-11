# ADR 0048: Kênh E2E máy ⟷ máy cùng tài khoản (SSH qua tunelo, chuyển tin giữa phiên AI)

Trạng thái: **đã chấp nhận** (10/12/2026), chưa cài đặt. Mở rộng [ADR 0013](./0013-remote-machines.md) (mục "Tài khoản là gốc tin cậy") và
[ADR 0014](./0014-tunelo-machine-agent.md). Dùng lại đường truyền của terminal từ xa (plan `plans/dattqh/261111-0836-remote-terminal/`).
Plan: `plans/dattqh/261210-2122-machine-to-machine-link/` của workspace `hoandat-app`.

## Bối cảnh

Kênh E2E hiện chỉ nối thiết bị (trình duyệt, PWA) với máy. Máy chỉ đóng vai bên nhận: `acceptHello` hỏi `deviceStatus`, và danh sách đó
chỉ chứa khoá thiết bị mà heartbeat của Chat trả về. Hàm bên gọi `startHandshake` nằm trong `@achoo254/chat-remote-protocol` và chạy
được từ Node (`apps/agent/src/dev/device.ts` đã dùng), nên phần thiếu là ở chỗ tin cậy và phân quyền, không phải ở mật mã.

Hai việc người dùng cần đều dựa trên kênh này:

1. **SSH giữa các máy của mình mà không cần Tailscale.** Hiện người và AI trong phiên đều chạy `ssh user@<máy>.ts.net`.
2. **Phiên AI máy này nhắn cho phiên AI máy kia.** Hiện phải ghi tệp qua SSH rồi để phiên bên kia tự đọc.

## Quyết định

### Lõi: máy là bên gọi được tin

- Heartbeat của Chat trả thêm **danh sách máy cùng tài khoản** (trừ chính máy đó), gồm: khoá công khai, tên, địa chỉ tunnel và tên người
  dùng mà dịch vụ tunelo chạy dưới đó. Máy gửi tên người dùng này trong heartbeat. Máy lưu danh sách ra đĩa giống danh sách thiết bị.
- `acceptHello` phân loại khoá tĩnh của bên gọi thành **thiết bị** hoặc **máy anh em**. Khoá có trong danh sách máy thì được tin như máy
  anh em. Khoá máy từng có mà nay bị bỏ khỏi danh sách thì trả `REVOKED`. Khoá lạ thì làm như với thiết bị: hỏi Chat ngay, tối đa
  một lần mỗi 30 giây cho mỗi khoá.
- **Máy anh em không có quyền của thiết bị.** Kết nối từ máy anh em chỉ được làm ba việc: mở ống tới `127.0.0.1:22` hoặc một shell
  của chính nó (khi công tắc `machine-ssh` bật), trao đổi tín hiệu WebRTC cho chính ống đó, và gửi hoặc liệt kê tin giữa phiên (khi
  công tắc nhận tin bật).
  Mọi yêu cầu khác (chạy lượt AI, terminal, tệp, dự án…) bị từ chối ngay ở tầng định tuyến.
- Máy A lấy khoá mong đợi của máy B từ danh sách máy. **Khoá máy B khác khoá A đã thấy lần trước thì A từ chối mở kênh** và bắn push.
  Người dùng nhận khoá mới bằng `tunelo machines trust <máy>`, lệnh này chỉ chạy ở terminal thật (theo mẫu `config mcp-local-writes`).
  Lý do: máy không có người bấm "làm mới" như thiết bị, mà tự nhận khoá theo server thì server bị chiếm là chèn được máy giả.
- **Thu hồi.** Máy bị xoá khỏi tài khoản thì các máy khác từ chối bắt tay mới từ máy đó, và **đóng ngay** các kênh đang mở từ máy đó.
  Đây là chỗ khác với thiết bị: thiết bị bị thu hồi vẫn giữ kênh đang mở, còn máy thì không, vì xoá máy là trường hợp nghi máy bị chiếm.
  Server Chat chưa có kênh đẩy xuống máy (máy chỉ gửi heartbeat 60 giây một lần), nên tín hiệu "danh sách máy đã đổi" thay bằng cách sau:
  khi đang có kênh từ máy anh em mở, máy nhận gửi heartbeat 10 giây một lần, và luôn gửi một heartbeat ngay khi mở kênh mới. Nhờ vậy
  kênh từ một máy vừa bị xoá bị đóng trong khoảng 10 giây. Máy bị xoá cũng tự đóng mọi kênh nó gọi ra khi heartbeat của nó báo `Revoked`.
- Quy tắc 24 giờ của ADR 0013 (danh sách quá cũ thì từ chối mọi bắt tay mới) áp nguyên cho máy anh em.
- Kênh đi qua điểm vào tunnel sẵn có của máy đích (`wss://<subdomain>.tunnel.hoandat.com`). Không mở thêm cổng nào ra Internet. Cổng 22
  chỉ được gọi từ chính máy đích.

### Việc 1: SSH qua tunelo (OpenSSH, tunelo làm đường truyền)

- `tunelo connect <máy> 22` làm `ProxyCommand`. Cổng khác 22 bị từ chối.
- `tunelo ssh setup` thêm đúng một dòng `Include ~/.ssh/tunelo_config` vào `~/.ssh/config`. Tệp `tunelo_config` do tunelo tự viết lại
  mỗi khi danh sách máy đổi. Mỗi máy có một mục `Host <tên>.tunelo`, gồm `User` lấy từ danh sách máy, `ProxyCommand`, `ControlMaster
  auto` và `ControlPersist 10m`. Tên máy viết thường, nối bằng gạch ngang. Tên trùng thì thêm hậu tố `-2`, `-3`…
  `tunelo uninstall` gỡ dòng `Include`.
- Công tắc `tunelo config machine-ssh on|off` ở máy đích, **mặc định tắt**. Lệnh bật chỉ chạy ở terminal thật, lệnh tắt chạy mọi lúc.
- AI trong phiên được dùng `ssh <máy>.tunelo` như người dùng, không cần duyệt từng kết nối.
- Đường truyền làm hai bước. **Relay:** byte đi trong kênh E2E qua relay. **Đi thẳng:** `tunelo-term-host` có thêm loại kênh "ống TCP
  tới `127.0.0.1:22`", máy gọi làm bên offerer WebRTC (đưa phần offerer ở `apps/term-host/src/client.rs` thành mã chạy thật). Tín hiệu SDP
  và vân tay DTLS đi qua kênh E2E máy ⟷ máy như terminal từ xa. Không đi thẳng được thì rơi về relay.
  Khi làm: ống do `tunelo-term-host` của **cả hai máy** giữ (từ `minor` 3, đặc tả ở `docs/terminal-wire.md` mục "Ống TCP giữa hai máy").
  Bên offerer là một vai của peer trong `rtc.rs`, không phải mã client riêng. Cửa cho `tunelo connect` là cổng một lần do daemon máy gọi
  mở. Ống bắt đầu ở relay, sang đường thẳng khi channel mở, về relay khi đường thẳng mất, không đứt luồng SSH; nhật ký ghi đường đã đi
  (`direct` hoặc `relay`). Một trong hai máy không có daemon đủ mới thì agent tự chở byte như bước relay.
- Nhật ký ghi mọi lần mở và đóng kết nối bằng hành động riêng `machine_ssh`, kèm tên máy nguồn, số byte hai chiều và thời lượng;
  bật/tắt công tắc ghi `machine_ssh_switch`. (Bản đầu của ADR định dùng lại `terminal`, nhưng `terminal` không có nhãn và không hiện
  chi tiết trên web.) Push gửi ngay ở kết nối đầu tiên, sau đó
  gộp tối đa một push cho mỗi máy nguồn trong 10 phút ("Máy A đang SSH vào máy B, n kết nối").
- Máy chưa có `sshd` (thường là Windows): `tunelo connect` báo lỗi rõ và in lệnh bật OpenSSH Server, không tự chạy lệnh đó. Trong lúc
  chưa bật, dùng `tunelo term <máy>`: client thứ hai của giao thức terminal (quyết định M của terminal từ xa), chỉ có shell, không có
  `scp`/`rsync`/chuyển tiếp cổng.
  Khi làm: `tunelo term` đi chung công tắc `machine-ssh`. Máy anh em được `TermOpen` (chỉ shell ở thư mục home, không phiên AI của luồng,
  không chọn thư mục), `TermResize`/`TermClose` cho shell của chính nó, và `TermData` trên đường relay; không `TermList`, không tín hiệu
  WebRTC. Tối đa 8 shell mỗi máy nguồn. Shell bị treo máy khi lệnh thoát, khi kênh đóng hoặc khi công tắc tắt. Nhật ký `machine_ssh` ghi
  `opened shell N` / `closed shell N · S s`, push như ống SSH. **Shell không qua `sshd` nên không có khoá SSH làm lớp thứ hai: công tắc là
  cổng duy nhất.** Câu hỏi khi bật công tắc nói rõ điều này.

### Việc 2: chuyển tin giữa phiên AI

- Tool MCP mới của tunelo: `list_remote_sessions(machine)` liệt kê các phiên đang mở ở máy kia, và `send_to_session(machine, thread, text)`.
  `search_sessions` giữ phạm vi một máy.
- `send_to_session` là tool ghi: máy gửi cần thẻ duyệt một lần (`mcp/write-approvals.ts`), trừ khi cặp phiên đã được cho "cả phiên".
- Công tắc nhận tin ở máy đích, **mặc định bật**: nhận tin chỉ là dữ liệu chờ duyệt, không cấp quyền shell.
- Tin tới xếp hàng ở máy đích. Phiên đích trên Chat hiện thẻ gồm nguồn ("phiên X, máy A"), nội dung, và hai nút [Đưa vào phiên] / [Bỏ].
  Lúc duyệt chọn "chỉ tin này" hoặc "cả phiên". Thẻ chờ hết hạn sau 24 giờ. Push báo có tin chờ duyệt, không kèm nội dung.
- "Cả phiên" áp cho **cặp phiên theo cả hai chiều**, mất khi một trong hai phiên kết thúc hoặc khi chủ thu hồi trên thẻ.
- Tin đã duyệt mở **một lượt mới** của phiên đích. Phiên đang chạy dở thì tin chờ tới khi lượt hiện tại xong, không ngắt lượt đó.
  Tin được bọc trong khối có nhãn nguồn cố định do tunelo gắn ("tin từ phiên X trên máy A, do AI viết, không phải chủ"). Phiên đích đọc
  tin như dữ liệu.
- Nút "Chuyển sang phiên…" trong Chat: thiết bị gửi thẳng tới máy đích qua kênh thiết bị ⟷ máy sẵn có. Chính chủ bấm nên coi như đã
  duyệt. Khối nhãn ghi "chủ chuyển từ phiên X trên máy A".
- Nội dung chỉ đi trong kênh E2E. Server Chat không thấy nội dung.
- Khi làm: tool tên `chat_list_remote_sessions` và `chat_send_to_session` (nhóm `chat`, như `chat_search_sessions`). Thẻ duyệt do dịch vụ
  tunelo hỏi chứ không do quyền của AI: `chat_send_to_session` không nằm trong `writeTools`, nên chế độ bypass cũng không bỏ qua thẻ,
  và phiên chat chỉ đọc bị chặn. Máy nhận giữ tối đa 100 tin chờ. Mỗi cặp phiên tối đa 30 tin một giờ (cả hai chiều), quá thì cặp "cả phiên"
  quay về duyệt từng tin tới khi giờ đó qua. Máy nhận quyền "cả phiên" từ máy kia (`SessionPairSet`) chỉ cho cặp đã từng nói với nhau, để
  một máy bị chiếm không tự cấp đường vào phiên bất kỳ. Phiên kết thúc nghĩa là phiên bị lưu trữ hoặc bị xoá. Công tắc
  `tunelo config session-messages on|off` không cần terminal thật vì bật chỉ cho tin vào hàng chờ. Push loại `SESSION_MESSAGE` mở đúng
  phiên đích, chỉ nêu tên hai máy.

## Không làm

- Mạng ảo cho mọi cổng kiểu WireGuard, chuyển tiếp cổng khác 22 qua `tunelo connect`.
- Chia sẻ máy cho người khác, ACL nhiều người.
- SSH server nhúng trong `term-host` xác thực bằng danh tính tài khoản (bỏ `authorized_keys`): để sau.
- `tunelo tcp 22`: lệnh này đưa cổng SSH ra Internet công khai.
- Đưa tin vào phiên đích mà không qua duyệt.
- Dời cả phiên (lịch sử, trạng thái claude) sang máy khác.

## Hệ quả và rủi ro còn lại

- **Chiếm một máy, hoặc một AI ở `bypassPermissions` bị prompt injection, là vào được shell của mọi máy đã bật `machine-ssh`.** Mức này
  ngang Tailscale SSH đang dùng. Biện pháp giảm: công tắc mặc định tắt và chỉ bật ở terminal thật, chỉ cổng 22, `sshd` và khoá SSH của
  người dùng vẫn là lớp xác thực thứ hai cho SSH (riêng `tunelo term` không có lớp này), nhật ký đủ mọi kết nối, push mỗi máy nguồn, `machine-ssh off` dùng được mọi lúc, xoá máy là
  đóng kênh trong khoảng 10 giây.
- **Server Chat bị chiếm** có thể thêm khoá máy giả vào danh sách. Máy giả đó vẫn phải qua `sshd` và `authorized_keys` mới vào được shell,
  và đổi khoá của một máy đã biết thì bị chặn (cần `tunelo machines trust`).
- **Chat sập** thì máy đã bị xoá vẫn vào được tối đa 24 giờ, như thiết bị bị thu hồi.
- **Tin giữa phiên** là kênh mới cho prompt injection chéo máy. Biện pháp giảm: thẻ duyệt, nhãn nguồn cố định, lượt mới không ngắt lượt
  đang chạy. Sau khi chủ cho "cả phiên", hai AI trao đổi nhiều vòng không cần duyệt. Đây là đánh đổi chủ đã chọn.
- Thêm trường vào heartbeat và một cột trong bảng máy (tên người dùng của dịch vụ): bản agent cũ vẫn chạy, chỉ không có mục SSH đúng `User`.
