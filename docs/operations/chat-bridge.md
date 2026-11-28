# Chat Bridge: vận hành

Bridge chạy trong chính process `chat-api` (không có process hay app pm2 mới). Hướng dẫn người dùng: [`integrations/chat-bridge.md`](../integrations/chat-bridge.md); quyết định: [ADR 0022](../adr/0022-chat-bridge.md).

## Bật và tắt

Tắt mặc định. Bật bằng `/opt/chat/.env`:

```
BRIDGE_ENABLED=true
TELEGRAM_API_ID=<số>
TELEGRAM_API_HASH=<chuỗi 32 ký tự>
```

rồi `pm2 startOrReload /opt/chat/infra/ecosystem.config.cjs --only chat-api --update-env`. `TELEGRAM_API_ID` và `TELEGRAM_API_HASH` phải đặt cùng nhau (thiếu một thì server không khởi động); không đặt cả hai thì Bridge chạy nhưng không có ứng dụng nào để kết nối. `BridgeService` trả `bridge_disabled` khi cờ tắt. Env nằm trên iCloud `ENV production/chat-next/telegram-api.env`, không bao giờ trong repo.

Gửi từ Chat không có cờ riêng: mỗi chat tự bật bằng `external_chats.direction` (`both`), chat mới mặc định `both`. **Tắt khẩn cấp việc gửi** mà vẫn giữ đồng bộ đọc:

```sql
UPDATE external_chats SET direction = 'in';
UPDATE external_outbox SET status = 'cancelled' WHERE status IN ('pending', 'sending', 'failed', 'unknown');
```

(chạy sau khi sao lưu DB; tin đã sang Telegram giữ nguyên ở đó). Gỡ `BRIDGE_ENABLED` thì cả đồng bộ lẫn gửi dừng.

**Hoàn tác** là gỡ `BRIDGE_ENABLED` (hoặc đặt `false`) và reload: loop dừng, phiên Telegram còn lại trong DB nhưng không ai dùng. Dữ liệu đã nhập giữ nguyên (chat chỉ đọc); muốn xoá thì ngắt kết nối kèm xoá chat ở Cài đặt, hoặc xoá tài khoản.

## Dữ liệu

Migration `0044_external_outbox.sql` thêm bảng `external_outbox` (hàng đợi gửi, không chứa nội dung tin: engine đọc tin theo `chat_id`, `seq` lúc gửi). Migration `0042_chat_bridge.sql` chỉ thêm: bảng `external_accounts`, `external_chats`, `external_users`, `external_messages`, `external_tombstones`, `external_logouts`, cột `users.external_source` và trigger xoá tài khoản. Binary trước chạy được trên schema mới. Không có chiều xuống cần chạy khi rollback code (xem [Hoàn tác](#bật-và-tắt)); `activate-release.sh` sao lưu DB trước khi migrate. Danh mục dữ liệu: [`privacy/data-inventory.md`](../privacy/data-inventory.md).

## Topic của nhóm forum

Migration `0045_external_topics.sql` thêm bảng `external_topics` (id topic của app ngoài sang id topic của Chat; id Telegram là id tin mở topic, không liên tục). Một nhóm Chat là bản sao forum khi `chats.forum` đúng và có dòng trong `external_topics`:

```sql
SELECT x.external_chat_id, c.forum, count(t.*) AS topics_mapped
FROM external_chats x JOIN chats c ON c.id = x.chat_id
LEFT JOIN external_topics t ON t.account_id = x.account_id AND t.external_chat_id = x.external_chat_id
GROUP BY 1, 2 ORDER BY 1;
```

- Nhóm đã đồng bộ phẳng từ trước có `forum = false` và không có dòng ánh xạ; chỉ đổi bằng "Đồng bộ lại theo chủ đề" của người dùng (xoá rồi bật lại), không có việc nào trong DB để chạy tay.
- Không có cờ riêng cho topic: engine dùng topic khi adapter khai `topics` và hội thoại là forum. Gặp sự cố thì đưa bản server trước lên (hoàn tác theo [`deployment-guide.md`](../deployment-guide.md)); dữ liệu topic đã nhập vô hại với bản cũ (bảng mới bị bỏ qua, nhóm vẫn là forum bình thường).
- Log: khi nhóm vượt 1.000 topic, `chat-api` ghi một dòng cảnh báo cho mỗi topic thừa ("the chat holds the most topics it may"); tin của topic đó nằm ở General.
- Tin gửi vào topic không có ánh xạ báo `failed` với lý do `topic_unmapped` trong `external_outbox.last_error`.

## Ghim

Migration `0047_external_outbox_pins.sql` thêm hai kiểu việc `pin_message` và `pin_topic` và cột `pinned` (trạng thái muốn có) vào `external_outbox`; một hàng cho mỗi tin hay topic, nên ghim rồi bỏ ghim liên tiếp chỉ gửi trạng thái cuối. Với `pin_topic`, cột `seq` giữ id topic của Chat. Migration `0046_external_messages_orphans.sql` xoá khoá tin mồ côi của các bản sao đã gỡ (trước đó gỡ rồi bật lại cùng một chat đồng bộ không nhập được tin nào).

- Danh sách tin ghim của Telegram đọc mỗi lần backfill xong và mỗi lần engine khởi động với chat đã đồng bộ; chỉ thêm ghim, không gỡ ghim đặt trong Chat.
- Ghim bị Telegram từ chối dứt khoát: hàng chuyển `failed` kèm lý do ở `last_error`, trạng thái ghim trong Chat được trả về như cũ; giao diện nhận một thông báo qua `ListBridgeOutbox` (hàng được đóng `cancelled` ngay khi liệt kê nên chỉ báo một lần). Truy vấn xem:

```sql
SELECT chat_id, seq, op, pinned, status, last_error FROM external_outbox
WHERE op IN ('pin_message', 'pin_topic') ORDER BY id DESC LIMIT 20;
```

- Log `chat-api`: dòng "pinned messages outside the imported history are not pinned in Chat" kèm số tin bị bỏ qua vì cũ hơn cửa sổ lịch sử.
- Hoàn tác: bản server trước bỏ qua các hàng ghim (kiểu việc lạ làm hàng thất bại, không ảnh hưởng gửi tin); không có việc chạy tay trong DB.

## Hành động lên người (nhật ký và giới hạn)

Migration `0049_external_audit.sql` thêm bảng `external_audit`: mỗi hành động Chat làm lên người ở app khác (tính năng `members`: xoá khỏi nhóm, phong hay gỡ admin) được ghi một dòng (tài khoản, hội thoại, hành động, id người, ai yêu cầu, kết quả `sent`, `failed` hoặc `limited`, lý do ngắn). Bảng chỉ thêm, không chứa tên hay nội dung tin. Giới hạn mỗi tài khoản là `MemberActionsPerHour` (mặc định 10) trong một giờ; vượt thì hàng đợi báo `failed` và người đó hiện lại.

```sql
SELECT created_at, chat_id, action, target, result, detail FROM external_audit ORDER BY id DESC LIMIT 30;
```

Tính năng tắt mặc định cho từng chat; bật ở bảng tính năng của chat (hỏi xác nhận). Tắt lại thì hàng chưa gửi bị huỷ.

Migration `0050_external_invites_confirmations.sql` thêm bảng `external_invites` (link mời của app kia đọc về để hiển thị, làm mới mỗi khoảng 10 phút), bảng `external_confirmations` (mã xác nhận lần hai của việc xoá nhóm: hợp lệ từ 10 giây đến 5 phút sau khi tạo, dùng một lần) và thêm kết quả `started` vào `external_audit` (ghi trước khi gửi việc không hoàn tác). Xoá nhóm bị giới hạn một lần mỗi giờ mỗi tài khoản; rời nhóm và mọi hành động khác theo `MemberActionsPerHour`.

**Một nút đồng bộ (ADR 0024).** `external_accounts.sync_state` là `off`, `syncing` hoặc `live`; `StartBridgeSync` chuyển `off` sang `syncing`, runner liên kết mọi cuộc trò chuyện (lúc khởi động, mỗi 5 lượt đọc trạng thái, và khi có tin từ cuộc chưa liên kết) rồi nhập lần lượt giữa các sự kiện; nhập xong hết thì `live`. Xem tiến trình: `SELECT sync_state FROM external_accounts;` và `SELECT count(*), count(*) FILTER (WHERE backfill_done) FROM external_chats WHERE account_id = <id>;`. Migration `0054` thêm `sync_state`, đưa mọi chat của tài khoản còn kết nối sang hai chiều, xoá các ghi đè tính năng; `0055` bỏ bảng `external_feature_defaults`. Bảng `external_chat_features` vẫn còn nhưng không còn API ghi: chỉ dùng khi cần tắt tay một tính năng của một chat đang gây lỗi (`INSERT … direction = 'off'`). Các RPC chọn chat, số tin, hướng, tính năng và mặc định trả `failed_precondition removed`.

Migration `0053_external_chats_photo_id.sql` thêm `external_chats.photo_id`: mã ảnh nhóm của app kia mà Chat đã chép hoặc gửi lần cuối (rỗng là không có ảnh, `NULL` là chưa đồng bộ lần nào), để chỉ chép khi ảnh đổi. Hàng `set_photo` trong outbox gửi ảnh nhóm của Chat. Migration `0051_external_feature_defaults.sql` thêm bảng `external_feature_defaults` (mặc định theo tài khoản; chat mới chép lúc tạo, «áp cho tất cả» ghi vào `external_chat_features`). Tính năng `alerts` làm tin mới của app kia không còn `silent` (đi qua chính sách đẩy thông báo của Chat); hàng `mark_read` trong outbox gửi vị trí đã đọc, mỗi chat một hàng có số cao nhất. Việc không thành công của mọi tính năng:

```sql
SELECT o.id, x.title, o.feature, o.op, o.status, o.attempts, o.last_error FROM external_outbox o
JOIN external_chats x USING (account_id, external_chat_id) WHERE o.status IN ('failed', 'unknown') ORDER BY o.updated_at DESC;
```

```sql
SELECT created_at, action, target, result, detail FROM external_audit WHERE action IN ('group_leave', 'group_delete') ORDER BY id DESC;
```

## Khoá

Phiên Telegram niêm phong bằng `SESSION_KEY` (nhãn riêng, AAD gắn id tài khoản, chủ và ứng dụng). Xoay khoá theo [`key-rotation.md`](./key-rotation.md): `reseal` in dòng `resealed bridge account secrets`; secret không mở được (`unreadable`) thì tài khoản đó phải đăng nhập lại.

## Theo dõi

Log có `component=bridge` kèm `external_account_id` và `source`; không có số điện thoại, mã, khoá phiên hay nội dung tin (khoá `phone`, `session`, `auth_key`, `phone_code_hash`, `message_text` bị che). Lỗi gần nhất của từng tài khoản (tối đa 512 ký tự) hiện ở trang Kết nối ứng dụng. Lỗi đó được ghi khi vòng đồng bộ dừng rồi kết nối lại, và được xoá khi lần chạy sau đã giữ được bằng hai lần backoff tối đa (10 phút với cấu hình mặc định), nên một lỗi đã qua không nằm mãi trên trang. Lỗi nội bộ của chính Telegram (mã 500, ví dụ `RPC_MCGET_FAIL`, `INTERNAL`) được adapter gửi lại đúng lời gọi đó tối đa hai lần (chờ 0,5 giây rồi 2 giây) trước khi báo lên engine, chỉ với tài khoản đã đăng nhập (bước đăng nhập không gửi lại). Lời gọi gửi tin giữ nguyên `random_id` nên Telegram trả lại tin đã nhận thay vì tạo tin thứ hai; tạo link mời, thêm người và xoá nhóm không có khoá đó nên không gửi lại. Mốc xoá lỗi chỉ tính theo thời gian chạy: lần chạy treo vì mất mạng quá 10 phút cũng làm lỗi cũ biến mất. Trạng thái tài khoản (`active`, `needs_login`, `stopped`):

```sql
SELECT id, owner_id, source, status, last_error, lease_until FROM external_accounts;
SELECT account_id, external_chat_id, chat_id, history_window, backfill_done FROM external_chats;
SELECT count(*) FROM external_logouts;   -- đăng xuất đang chờ của tài khoản đã xoá
```

- Hàng đợi gửi: trong mỗi chat, tin nhắn (gửi, sửa, xoá) đi theo thứ tự, thành viên, link mời, rời và xoá nhóm cũng vậy (mỗi tính năng một hàng riêng); mọi trạng thái khác (topic, ghim, reaction, tắt tiếng, đã đọc, thông tin nhóm) mỗi đối tượng một hàng, nên một lệnh đang thử lại chỉ chặn chính đối tượng đó. Ghim hay reaction cho một tin chưa gửi xong thì chờ tin đó. Xem việc đang chờ hoặc hỏng bằng
  ```sql
  SELECT status, op, count(*), max(attempts) FROM external_outbox GROUP BY status, op;
  SELECT chat_id, seq, op, status, attempts, last_error, updated_at FROM external_outbox
    WHERE status IN ('failed', 'unknown') ORDER BY id DESC LIMIT 20;
  ```
  Trạng thái: `pending` (chờ lượt hoặc chờ thử lại), `sending` (đang gửi), `sent`, `failed` (Telegram từ chối hoặc hết 10 lần thử: người dùng thấy và chọn gửi lại hay xoá), `unknown` (đang gửi dở quá 10 phút trước khi server chạy lại; chỉ người dùng quyết), `cancelled`. Một dòng kẹt `sending` hơn 10 phút tự thành `unknown`.
- Gửi cách nhau tối thiểu 0,7 giây mỗi tài khoản; FloodWait và SLOWMODE làm cả tài khoản dừng gửi đúng số giây được báo. Phiên bị thu hồi giữ nguyên hàng đợi, đăng nhập lại là gửi tiếp.
- Một tài khoản chỉ nối từ một process nhờ `lease_holder`/`lease_until` (hết hạn sau 1 phút không gia hạn).
- Mất kết nối: engine nối lại sau 1 s, gấp đôi tới 5 phút; tin sửa, xoá và tin đến lúc tắt về từ trạng thái update đã lưu.
- FloodWait của Telegram: engine chờ đúng số giây rồi tiếp tục. Giữa hai lần gọi lịch sử có nghỉ 300 ms.
- `differenceTooLong` (tắt quá lâu): engine nhập lại cửa sổ lịch sử của các chat đã đồng bộ (tin đã có được bỏ qua).
- Telegram báo phiên bị thu hồi: tài khoản sang `needs_login`, người dùng đăng nhập lại ở Cài đặt.
- Đọc định kỳ (những gì Telegram không đẩy sự kiện): mỗi lượt cách nhau 2 phút (`StatePoll`). Trạng thái hội thoại (tắt tiếng, ghim, đánh dấu chưa đọc) đọc cho mọi chat ở mỗi lượt. Reaction, thông tin nhóm (tên, mô tả), thành viên và link mời đọc mỗi 5 lượt, mỗi lần 20 chat xoay vòng (`pollBudget`, chống FloodWait). Mỗi lần, tối đa nửa ngân sách dành cho các chat có sự kiện trực tiếp trong 30 phút gần nhất (mới nhất trước), nửa còn lại xoay vòng như cũ. Vì vậy ở chat đang có người nói chuyện, các thay đổi Telegram không đẩy (reaction của người khác trên tin không phải của chủ, mô tả nhóm, thành viên vào ra) về Chat trong khoảng 10 phút; chat im lặng vẫn có thể trễ tới khoảng 100 phút với khoảng 190 chat. Reaction trên tin của chủ, tin mới, sửa, xoá, ghim và topic đến bằng sự kiện trong vài giây (đo 28/11/2026, G35, G36, G42 ở `docs/acceptance.md`).
- Lệnh của chính phiên (ghim, thêm và xoá người, đổi tên, đổi ảnh, reaction, sửa topic): Telegram chỉ báo kết quả trong câu trả lời của lời gọi, không qua luồng cập nhật; adapter đưa câu trả lời đó vào trình quản lý cập nhật (`applyResult`), và engine nối dòng hệ thống của Telegram vào dòng Chat đã tự đăng cho cùng thay đổi trong 5 phút (`linkOwnServiceEchoes`), nên mỗi thay đổi chỉ có một dòng.
