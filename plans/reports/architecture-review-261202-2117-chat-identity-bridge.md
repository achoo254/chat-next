# Architecture Review: Identity và Adapter/Bridge của Chat

Ngày: 2026-12-02 (Asia/Saigon). Phạm vi: `server/internal/bridge/**`, `server/internal/chat/{import,outbox,messages}*.go`, `server/migrations/0042*`, `0057-0092`, `apps/web/src/messaging/**`. Chỉ đọc: không sửa code, không chạm DB, không chạy test. Mọi trạng thái dựa trên đọc mã; hành vi sống của Telegram/Zalo ghi NOT VERIFIED khi chưa kiểm được.

Quy ước tham chiếu: đường dẫn tính từ gốc repo `chat-next`. `S` = `server/internal/bridge`.

## 1. Executive Summary

- Mô hình thật: bridge đăng nhập **tài khoản cá nhân** của chủ (Telegram user qua MTProto `gotd`, Zalo cá nhân qua sidecar). Không có Telegram Bot hay Zalo OA trong bridge. `server/internal/botapi` là Bot API của chính Chat, không ra Telegram (tình huống 8 và phần OA của 9: Không áp dụng).
- Nền móng định danh vững: khóa ngoài theo id số ổn định (không theo username), `UNIQUE(source, external_ref)` chặn một tài khoản ngoài vào hai user nội bộ, puppet không có `idp_sub` nên không đăng nhập được, tin gửi ra chỉ cho chủ và luôn mang profile Telegram/Zalo của chính chủ, idempotency theo khóa `external_messages` + `random_id`.
- Không có finding Critical hoặc High. Có 3 finding Medium (ID-001 đang sửa, ID-002, ID-003) và 7 Low (ID-004 tới ID-010). Rủi ro lớn nhất theo mục tiêu "không mention nhầm người" nằm ở **phía client**: văn bản `@handle` trong tin Telegram đã import bị client tự nhận thành mention và tra theo username của user nội bộ (ID-003), và ở **phía adapter Telegram**: `Message.Mentioned` không được điền nên mention theo id phụ thuộc cache trong bộ nhớ (ID-002).
- Cập nhật sau review (commit `a1218ce4`): ID-001 đã sửa. Adapter Telegram nhận `@username` theo người dùng đi kèm tin và username của chủ, không khớp thì để text thường. ID-002 đã sửa một phần: adapter giờ điền `Mentioned` cho người Telegram gửi kèm tin, nhưng `userOf` vẫn chưa tra DB khi Telegram không gửi kèm. ID-003 để quyết định sau (cố vấn: 0,81 để lại).
- Cập nhật 02/12 tối: ID-006 đã sửa (commit `ec3befc5`). Chủ sở hữu quyết định: người dùng khác đăng nhập vào tài khoản ngoài đã ngắt kết nối kiểu giữ chat thì được kết nối như tài khoản mới và đồng bộ lại; chat đã giữ vẫn thuộc chủ cũ, số điện thoại lấy từ tài khoản đó bị xoá khỏi chủ cũ. Tài khoản còn đang kết nối vẫn bị từ chối.
- ID-004 đã kiểm thực nghiệm trên nhóm thử: Chat gửi `@username` không kèm entity, Telegram tự gắn entity `mention` và người được nhắc nhận thông báo (bot thử phong admin tạm để đọc entity, sau đó đã hạ lại). Hành vi giống một client Telegram gõ cùng chữ đó; giữ nguyên, không xem là lỗi. Lưu ý: `@handle` gõ trong Chat nhắc người Telegram có handle đó, không phải user nội bộ cùng tên.
- ID-003 đã sửa (commit `843ad4ce`): trong mọi chat đồng bộ (Telegram, Zalo), web không còn đọc `@word` là username của user Chat. Chữ đó không mở thẻ người, không tô "nhắc tôi" và không tính vào mention của bạn; mention theo id vẫn hoạt động. Đã kiểm trên prod ở nhóm thử.
- ID-005 đã sửa (commit `d095ac93`): ngắt kết nối kiểu nào cũng xoá số điện thoại của chủ, trừ khi chủ còn tài khoản khác đang kết nối; ghi số cho chủ thì gỡ số đó khỏi người giữ trước. Prod lúc sửa không có số trùng.
- ID-007 đã sửa (commit `ee99e3c5`): username sinh từ IdP bắt đầu bằng `ext_` được đổi thành `ext...` (ví dụ `ext-lan` thành `extlan`). Prod lúc sửa không có user thật mang tiền tố này nên không cần sửa dữ liệu; chưa thêm CHECK ở DB.
- ID-002 đã sửa phần còn lại (commit `5a8f6832`): trước khi nhập tin, engine tra người được mention theo id trong các puppet của tài khoản (bỏ qua user đã xoá) khi cache trượt, và id tài khoản ngoài (`external_ref`) được hiểu là chủ. Người được mention được thêm vào chat để mention không bị bỏ, cả khi tin được sửa để thêm mention (commit `df9652f9`). Người Chat chưa từng gặp vẫn để text thường (không tạo puppet từ một id trần). Việc tra chạy ngoài giao dịch nhập; `userOf` vẫn chỉ đọc cache đã nạp. Không đổi lược đồ, không sửa dữ liệu.
- ID-008 đã sửa (commit `aa60ce7d`), chọn hướng "id có tiền tố theo loại peer" kèm bỏ qua phần không đọc được, vì hướng này không làm mất tin và không đụng dữ liệu cũ: nhóm thường không có trong sách giữ id riêng `chat:<id>` (như kênh); người gửi không đọc được thì gán cho chính cuộc trò chuyện chứa tin (tin và dòng hệ thống của chủ vẫn là của chủ); reaction và phiếu bầu từ peer không đọc được bị bỏ qua; engine từ chối người không có id (tin đó bị bỏ qua có log) thay vì tạo puppet dùng chung. Dữ liệu cũ: các tin đã gán cho puppet `unknown` giữ nguyên vì không còn cách biết người gửi thật; không viết migration. Puppet `unknown` cũ không nhận thêm tin mới.
- ID-009 đã sửa (nhánh `fix/duplicate-insert-and-flaky-tests`): ghi lại cùng khoá cho đúng tin Chat cũ vẫn không làm gì (idempotent). Khoá đã ghi cho tin Chat khác thì `insertMessage` trả lỗi `errMessageKeyTaken`; khi nhập tin, giao dịch hoàn tác nên bản chép thứ hai không ở lại Chat, lượt chạy dừng rồi kết nối lại và bỏ qua tin đã có. Khi ghi khoá của tin Chat vừa gửi đi, lỗi chỉ ghi log Warn (tin đã ra ứng dụng ngoài, đánh lỗi sẽ gửi lại). Một trang lịch sử nêu cùng id hai lần chỉ nhập một bản, là bản mới nhất. Test: tiến trình khác giữ khoá chưa commit, engine chờ rồi hoàn tác, Chat không có bản sao.
- Test chập chờn (cùng nhánh): `kb-file-view.test.tsx` bắn `document:ready` ngay khi thấy iframe, nhưng trang gắn listener `message` trong `useEffect` chạy sau khi iframe đã vào DOM; runner chậm thì tin rơi vào khoảng trống và `waitFor` chờ hết 5 s. Đo bằng listener đếm: lần đỏ có 0 listener lúc bắn, 1 listener ngay sau. Test giờ nói "ready" tới khi trang nghe. `TestKBFilesOverHTTP` đổi một ký tự đủ 6 bit của chữ ký (không phải ký tự cuối, có thể mang ít bit hơn và bị bộ giải mã bỏ qua), luôn sang ký tự khác.
- ID-010 đã sửa ở PR #11 (nhánh `feat/linked-account-shown`, chưa merge, chưa kiểm trên prod): thẻ tài khoản ở Cài đặt › Kết nối ứng dụng ghi "Tài khoản có ID kết thúc bằng …" với 4 ký tự cuối của id tài khoản ngoài (`AccountView.Label`, trường `label` của `BridgeAccount`); tài khoản đã nhả giữ nhãn theo id cũ, không biết id thì không hiện. Chưa làm: tên hiển thị, username hay số đã che của tài khoản ngoài, vì DB không lưu (số điện thoại cố ý không lưu) và phải thêm hàm đọc hồ sơ ở cả hai adapter.
- Quyết định đã chốt giữ nguyên: puppet riêng theo từng chủ; gộp identity toàn cục chỉ là hướng tương lai có điều kiện (mục 7).

## 2. Kiến trúc hiện tại

| Lớp | Vai trò | Evidence |
|---|---|---|
| Adapter (Telegram, Zalo) | Nói giao thức ngoài, phát sự kiện chuẩn hóa (`bridge.Message`, `Participant`, `Entity`) | `S/adapter.go:1-10`, `S/adapters/telegram/`, `S/adapters/zalo/` |
| Engine | Sở hữu trạng thái, thứ tự, ghi vào Chat; một runner cho mỗi tài khoản nhờ lease | `S/engine/engine.go:5`, `S/engine/store.go:113-117` |
| Puppet | Người ngoài = 1 hàng `users` (`idp_sub` NULL, `external_source`, username `ext_<id>`) + 1 hàng `external_users` | `S/engine/store.go:386-470` |
| Chủ tài khoản | `Participant.IsSelf` ánh xạ về `OwnerID`, không tạo puppet | `S/engine/store.go:387-389` |
| Idempotency | `external_messages` PK `(account_id, external_chat_id, external_msg_id)`; `external_outbox.random_id` cho gửi ra | `server/migrations/0042_chat_bridge.sql:80-92`, `S/engine/store.go:280-288` |
| Gate gửi ra | Chỉ chủ tài khoản, chỉ nội dung thường, chỉ khi `direction='both'` và tài khoản chưa `stopped` | `server/internal/chat/outbox.go:41-62`, `:210-235` |
| UI kết nối | Đăng nhập (trường nhập / QR), danh sách tài khoản, ngắt kết nối giữ hoặc xóa chat | `apps/web/src/messaging/settings/bridge-settings.tsx:136-210` |

Định danh nhiều tầng: (a) user nội bộ (`users`, `idp_sub`), (b) tài khoản ngoài của chủ (`external_accounts`, khóa `(source, external_ref)` = id số Telegram / uid Zalo), (c) người ngoài (`external_users` khóa `(account_id, external_user_id)`) trỏ tới puppet.

## 3. Sơ đồ hiện tại

### 3.1 Inbound (ngoài vào Chat)

```mermaid
sequenceDiagram
    participant EXT as Telegram/Zalo
    participant AD as Adapter
    participant EN as Engine runner (lease)
    participant DB as Postgres
    EXT->>AD: update / message
    AD->>EN: bridge.Message (From Participant, Entities, Mentioned?)
    EN->>DB: ensurePuppet(account, From) (find external_users, else create users+external_users)
    EN->>EN: ensureMentioned(Mentioned) -> r.puppets cache
    EN->>EN: mapContent(text, entities, userOf) (mention_name chỉ khi userOf biết)
    EN->>DB: ImportTx.Append + insertMessage (ON CONFLICT DO NOTHING) cùng tx
    EN->>DB: setOwnerMention theo lời của app ngoài (không suy từ text)
```

### 3.2 Outbound (Chat ra ngoài)

```mermaid
sequenceDiagram
    participant U as Chủ (Chat)
    participant CH as chat.outbox (linkedSendRule)
    participant OB as external_outbox
    participant EN as Engine sendRow
    participant AD as Adapter
    participant EXT as Telegram/Zalo (tài khoản chủ)
    U->>CH: gửi tin vào chat đã liên kết
    CH->>CH: chỉ chủ, direction=both, plain, account chưa stopped
    CH->>OB: queueSend(random_id)
    EN->>OB: lấy đầu hàng mỗi lane, startSending
    EN->>EN: outContent: mention_name -> participantOf(account,userId); kind lạ bị bỏ
    EN->>AD: SendMessage(entities, random_id)
    AD->>EXT: gửi bằng phiên của chủ (hiện profile Telegram/Zalo của chủ)
    EXT-->>EN: echo -> external_messages đã có khóa nên không nhập lại
```

### 3.3 Mention

```mermaid
flowchart TD
    A[Telegram entity] -->|MentionName userId| B[Entity kind mention + Mention=id]
    A -->|Mention @username| X[bị bỏ trong mapEntities: ID-001 đang sửa]
    Z[Zalo mentions uid,pos,len] --> C[Entity mention + Mentioned Participant]
    B --> D{r.puppets có id?}
    C --> E[ensureMentioned tạo/tìm puppet] --> D
    D -->|có| F[mention_name -> user puppet / chủ]
    D -->|không| G[bỏ entity, giữ text]
    F --> H[Append: chỉ giữ mention của member]
    G --> I[Client: rich-text tự nhận @word trong text -> tra username nội bộ: ID-003]
    O[Chat mention_name userId] --> P[participantOf account,userId] -->|biết| Q[InputMessageEntityMentionName cần access hash]
    P -->|không biết hoặc thiếu hash| R[bỏ entity, text còn nguyên: ID-004]
```

## 4. Compliance Matrix

| # | Nguyên tắc | Trạng thái | Evidence | Ghi chú |
|---|---|---|---|---|
| 1 | Canonical Identity: một user nội bộ có định danh ổn định không phụ thuộc username/profile ngoài | PASS | `server/internal/store/users.go:222` (khóa `idp_sub`), puppet username chỉ nhãn `S/engine/store.go:459`; `Participant.Username` không được lưu (grep `engine/*.go`) | Id nội bộ không đổi khi username đổi |
| 2a | External mapping theo id bất biến, không theo username | PASS | `S/adapters/telegram/mapping.go:95` (ID = id số), `server/migrations/0042_chat_bridge.sql:75-76`, `S/engine/store.go:395-398` | Đổi @username Telegram không tạo puppet mới |
| 2b | Xác minh quyền sở hữu khi liên kết | PASS | Đăng nhập thật: mã SMS/2FA `S/adapters/telegram/login.go:57,110`, QR Zalo `S/adapters/zalo/login_qr*.go`; `external_ref` lấy từ phiên vừa xác thực `login.go:173` | Không có đường nhập id tay |
| 2c | Một tài khoản ngoài vào hai user nội bộ | PASS | `server/migrations/0042_chat_bridge.sql:43`, `S/engine/control.go:148-159`, test `S/engine/engine_test.go:712` | Xem ID-006 (khóa lâu sau Ngắt kết nối giữ chat) |
| 2d | Ngắt kết nối | PARTIAL | `S/engine/control.go:340-385` (hủy outbox, xóa secret, logout), `:388-415` (xóa puppet) | Đường "giữ chat" không xóa `phone_hmac` (ID-005); đường xóa thì có `:407` |
| 3a | Profile puppet theo app ngoài (tên, ảnh, presence) | PASS | `S/engine/store.go:398-420`, `S/engine/people_photo.go`, test `people_photo_test.go:33` | Tên chỉ đổi khi `!NameUnknown` |
| 3b | Profile outbound luôn là profile ngoài của chủ; Chat không ghi đè | PASS | Không có gọi cập nhật profile/ảnh/username lên Telegram/Zalo (grep `UpdateProfile\|AccountUpdate\|UploadProfilePhoto` trong `S/` chỉ còn `AccountUpdateNotifySettings` ở `adapters/telegram/dialogs.go:136`); gửi bằng phiên của chủ `adapters/telegram/send.go`, `adapters/zalo/send.go:11-14` | Chat không thể giả danh profile khác |
| 4a | Mention Telegram → Chat (theo id) | PARTIAL | `adapters/telegram/mapping.go:172-173`, nhưng `Message.Mentioned` không được điền (`mapping.go:329-340`) và `userOf` chỉ biết `r.puppets` trong bộ nhớ `S/engine/engine.go:161,867-871` | ID-002 |
| 4b | Mention Telegram theo `@username` | FAIL (đang sửa) | `mapping.go:174` (`default: continue` bỏ `MessageEntityMention`) | ID-001 đã có hướng sửa |
| 4c | Mention Zalo → Chat | PASS | `adapters/zalo/mentions.go:92-120` (uid hợp lệ, trong biên text, bỏ `-1`), test `adapters/zalo/poll_test.go:65` | Tên puppet lấy từ text mention, `NameUnknown` |
| 4d | Mention Chat → Telegram/Zalo | PARTIAL | `S/engine/outbox.go:218-235`, `adapters/telegram/send.go:187-209` (cần access hash), `adapters/zalo/mentions.go:122-137` (chỉ nhóm) | Thiếu hash → thành text, xem ID-004 |
| 4e | Mention giả (text không có entity) | PARTIAL | Server không suy mention cho tin import (`server/internal/chat/messages.go:253-255`, `setOwnerMention` theo lời app ngoài `import.go:406-430`); nhưng client tự nhận `@word` (`apps/web/src/messaging/ui/rich-text.tsx:60-64,272-281`) | ID-003 |
| 4f | Text thường chứa `@` | PARTIAL | Như 4e; chiều ra: text `@handle` giữ nguyên khi gửi sang Telegram | ID-003, ID-004 |
| 5a | Puppet không có quyền nội bộ | PASS | `idp_sub NULL` (`S/engine/store.go:458`), phiên cần `idp_sub` (`server/internal/store/sessions.go:409`), không tìm/nhắn/thêm được (`server/internal/chat/users.go:44,613,936-945`, test `chat/import_test.go:288`), role trong chat chỉ phản chiếu app ngoài (`chat/import_members.go:45-55`) | |
| 5b | Puppet đăng nhập được | PASS (không thể) | Như 5a; username có tiền tố `ext_` chặn người dùng chọn tay `server/internal/profile/profile.go:49-55` | Xem ID-007 cho đường IdP-derived |
| 6a | Sender attribution inbound | PARTIAL | `S/engine/engine.go:655-661,914-919`; chủ → `OwnerID` | Nhánh `unknown` gộp người gửi (ID-008) |
| 6b | Sender attribution outbound | PASS | `server/internal/chat/outbox.go:230-232` (`me != owner` bị từ chối), gửi bằng phiên chủ | |
| 7a | Coupling adapter/engine | PASS | Giao tiếp qua `bridge.Adapter` + `Participant` mờ id (`S/adapter.go`), contract test `S/contracttest/` | Mention chưa có trong contract test (ghi ở mục 10) |
| 7b | Idempotency inbound | PARTIAL | PK `external_messages`, lease `S/engine/store.go:113-117`; nhưng `insertMessage` dùng `ON CONFLICT DO NOTHING` bỏ qua im lặng (`store.go:280-288`) | ID-009 |
| 7c | Retry/duplicate outbound | PASS | `random_id` + `forgetStale` → `unknown` + `maybe_sent` (`S/engine/outbox.go:30-45,130-175`); Zalo không có dedupe native nên `RetryUnsafe` và sent_log (`adapters/zalo/send.go:11-40,74-76`) | Sent log Zalo chỉ trong tiến trình: để chủ quyết khi nghi ngờ |
| 7d | Hai adapter/hai nguồn cho cùng sự kiện | PASS | Một runner mỗi tài khoản (lease), echo của tin Chat đã gửi trúng khóa `external_messages` (`outbox.go:409`, `service_lines.go:128`) | |
| 8 | Telegram Bot | Không áp dụng | `server/internal/botapi` là Bot API của Chat; `S/` không có token bot / `BotFather` / `ImportBotAuthorization`; đăng nhập Telegram chỉ qua số điện thoại `adapters/telegram/login.go:57` | |
| 9 | Zalo OA | Không áp dụng | `S/` không có API OA; Zalo qua QR cá nhân `adapters/zalo/login_qr.go` | Phần Zalo cá nhân xem ma trận trên |

## 5. Findings

Không có Critical hoặc High. Phân loại: **Lỗi** = hành vi sai đã chứng minh bằng mã; **Rủi ro** = chưa chứng minh sự cố; **Cải tiến** = không sai nhưng có thể tốt hơn.

### ID-001 (đang sửa) Medium, Lỗi
- File: `S/adapters/telegram/mapping.go`.
- Evidence: `mapping.go:172-176` chỉ giữ `MessageEntityMentionName`, entity `MessageEntityMention` (`@username`) rơi vào `default: continue`.
- Hiện trạng: mention `@username` của Telegram mất styling/liên kết.
- Nguyên nhân gốc: entity này không mang user id.
- Hướng sửa đã chốt: resolve qua danh sách users đi kèm tin và username của chủ; không khớp để text thường.
- Lưu ý liên quan ID-003: phần "để text thường" vẫn bị client tự nhận thành mention nội bộ; cần sửa ID-003 cùng đợt để mục tiêu "không nhầm người" thật sự đạt.

### ID-002 Medium, Lỗi
- File: `S/adapters/telegram/mapping.go`, `S/engine/engine.go`, `S/engine/mentions.go`.
- Evidence: `adapter.go:219-223` quy định adapter điền `Message.Mentioned`; Zalo làm (`adapters/zalo/mentions.go:105-119`) nhưng Telegram không (`mapping.go:329-340` không có `Mentioned`). `ensureMentioned` (`mentions.go:26-41`) vì vậy không làm gì cho Telegram. `userOf` chỉ tra `r.puppets` (`engine.go:867-871`), map này khởi tạo rỗng mỗi lần khởi động runner (`service.go:171`) và chỉ được nạp từ người gửi trong lần chạy (`engine.go:660,918`).
- Hiện trạng: mention theo id (`MentionName`) tới một người chưa nhắn kể từ lần khởi động, hoặc tới chính chủ khi chủ chưa gửi tin nào trong lần chạy, bị bỏ (`format.go:74-79`); text còn, liên kết mất. Kết quả phụ thuộc thời điểm, khó tái hiện.
- Nguyên nhân gốc: hợp đồng `Mentioned` không được thực thi cho Telegram; cache `puppets` không nạp từ DB.
- Tác động: mention đúng người không hiện đúng; không gây nhầm người (an toàn theo hướng bỏ).
- Đề xuất: (1) Telegram điền `Mentioned` từ `peerBook.users` (dùng `participantUser`, `NameUnknown` đúng); (2) `userOf` rơi về tra `external_users` theo `(account_id, external_user_id)` khi cache trượt (hàm tra đã tương tự `participantOf` chiều ngược lại `outbox.go:200`).
- Mức thay đổi: S-M (2-4 file).
- Test cần thêm: `mapping_test.go` Telegram với `MentionName` tới user có trong `Users` của update; test engine với runner mới khởi động (cache rỗng) nhận mention tới người đã có puppet trong DB; mention tới chủ khi chủ chưa gửi tin.

### ID-003 Medium, Lỗi (client)
- File: `apps/web/src/messaging/ui/rich-text.tsx`, `apps/web/src/messaging/ui/message-item.tsx`, `apps/web/src/messaging/ui/mention-menu.tsx`.
- Evidence: client cộng thêm mention/hashtag/link tự nhận từ text (`rich-text.tsx:60-64`), với `mention` tra theo username (`rich-text.tsx:272-281`, `mention-menu.tsx:64-75` gọi `userIdByUsername`). Chỉ Zalo bị tắt (`message-item.tsx:213-216`: `app === "zalo" ? { noUsernames: true }`). Máy chủ thì không tự nhận mention cho tin import (`server/internal/chat/messages.go:253-255`). Phần "mention me": text bằng `@<username của chủ>` được tô như mention của chủ (`rich-text.tsx:273`).
- Hiện trạng: trong chat Telegram đã import, text `@alice` (không phải entity, hoặc entity `@username` bị ID-001 bỏ) hiển thị như mention bấm được và mở thẻ của user **nội bộ** tên `alice` nếu tồn tại và tra được. Đó là người khác với `@alice` trên Telegram.
- Nguyên nhân gốc: ngoại lệ chỉ khoanh cho Zalo; username Telegram và username Chat là hai không gian tên khác nhau nhưng client coi như một.
- Tác động: hiển thị/nhấn nhầm người (thẻ hồ sơ, gợi ý nhắn riêng); không ghi dữ liệu, không làm đổi số mention chưa đọc (server quyết).
- Đề xuất: tắt tự nhận mention theo username cho mọi chat có `externalApp` (đổi điều kiện thành "chat có nguồn ngoài"); `mention_name` có `userId` vẫn bấm được. Khi ID-001 resolve được thì entity đã mang id.
- Mức thay đổi: S (1-2 file web).
- Test cần thêm: `apps/web/test/message-entities.test.tsx` (đã có ca Zalo ở dòng 106) thêm ca `externalApp: "telegram"`: `@word` không thành nút; `mention_name` vẫn thành nút; `@<username chủ>` không tô "mention me".

### ID-004 Low, Rủi ro
- File: `S/engine/outbox.go`, `S/adapters/telegram/send.go`.
- Evidence: `outEntityKinds` bỏ kind lạ gồm `@username` của Chat (`outbox.go:209-216`); `participantOf` trả "không biết" cho người không phải puppet của tài khoản (`outbox.go:200-205`); Telegram bỏ mention khi chưa có access hash (`send.go:187-209`, `conn.go:26`). Trong cả hai trường hợp **text giữ nguyên**.
- Hiện trạng: text `@handle` do chủ gõ trong Chat đi sang Telegram như văn bản thường. Telegram có thể tự nhận handle hợp lệ thành mention thật tới tài khoản Telegram trùng handle. NOT VERIFIED (cần thử trên tài khoản thử; không kiểm được từ mã).
- Nguyên nhân gốc: không phân biệt không gian tên username.
- Tác động: thấp (chủ tự gõ vào cuộc trò chuyện của mình); nhưng có thể ping nhầm người ngoài.
- Đề xuất: chưa sửa mã; kiểm tra thực nghiệm trước. Nếu xác nhận, cân nhắc cảnh báo ở composer khi chat là chat đồng bộ và text chứa `@handle` không phải mention_name.
- Mức thay đổi: S (nếu làm cảnh báo).
- Test cần thêm: ca outbound có `@word` không entity xác nhận adapter không tự thêm entity; kiểm thủ công 1 lần trên tài khoản thử.

### ID-005 Low, Lỗi (riêng tư)
- File: `S/engine/control.go`, `server/migrations/0066_users_phone_find_by_phone.sql`.
- Evidence: đường xóa chat xóa `phone_hmac` (`control.go:405-409`, chú thích "without it nobody can find the owner by it"); đường giữ chat (`control.go:340-385`) không làm. Chỉ mục `users_phone_hmac_idx` không UNIQUE (`0066:19`); tra theo số dùng `u.phone_hmac = $2 ... AND u.id <> $3` (`server/internal/chat/users.go:411`).
- Hiện trạng: sau Ngắt kết nối kiểu giữ chat, chủ vẫn tìm thấy được bằng số điện thoại lấy từ tài khoản đã ngắt. Hai user cùng `phone_hmac` (số đổi chủ) không bị chặn.
- Nguyên nhân gốc: dọn dẹp chỉ ở một nhánh.
- Đề xuất: xóa `phone_hmac` ở cả hai nhánh Ngắt kết nối (hoặc ghi rõ đây là chủ ý); xử lý hai chủ cùng số ở kết quả tìm (trả không khớp khi trùng) hoặc xóa bản cũ khi ghi bản mới.
- Mức thay đổi: S.
- Test cần thêm: ngắt kết nối giữ chat rồi tìm theo số không ra; hai user cùng hash.

### ID-006 Low, Rủi ro
- File: `S/engine/control.go`.
- Evidence: `saveLogin` từ chối khi hàng `(source, external_ref)` thuộc chủ khác (`control.go:148-159`); Ngắt kết nối giữ chat chỉ chuyển `status='stopped'` và giữ hàng (`control.go:380-384`).
- Hiện trạng: người dùng A ngắt kết nối (giữ chat) khiến người dùng B không thể kết nối cùng tài khoản ngoài (dù B chứng minh được quyền sở hữu bằng mã đăng nhập) cho tới khi A xóa tài khoản hoặc bị xóa. Trong đơn tenant một người vận hành, xác suất thấp.
- Đề xuất: giữ hành vi; ghi vào câu hỏi mở để chủ quyết (mục 12).
- Mức thay đổi: S nếu làm (chuyển chủ khi stopped và chủ mới chứng minh được).
- Test cần thêm: A ngắt giữ chat, B kết nối: hành vi mong muốn được chốt bằng test.

### ID-007 Low, Rủi ro
- File: `server/internal/profile/profile.go`, `server/internal/store/users.go`.
- Evidence: tiền tố `ext_` chỉ bị chặn ở `ValidUsername` cho username người dùng nhập (`profile.go:49-50`; dùng ở `chat/users.go:444,573`, `rpc/users_service.go:118`). Username tự sinh từ IdP (`UsernameBase`/`UsernameCandidate` `profile.go:62-112`, dùng ở `store/users.go:192`) không lọc `ext_`. Không có CHECK ở DB cho username có tiền tố này.
- Hiện trạng: user thật có thể mang username dạng `ext_123` (từ `preferred_username` của IdP), giống nhãn puppet. Quyền không đổi (puppet nhận diện bằng `external_source`), chỉ gây nhầm lẫn và có thể va chạm unique khi tạo puppet (`createPuppet` thử lại 2 lần với id mới, `store.go:432-438`).
- Đề xuất: lọc tiền tố trong `UsernameBase` (thêm hậu tố/đổi) và/hoặc CHECK `external_source IS NOT NULL OR username !~ '^ext_'` thêm bằng `NOT VALID` rồi `VALIDATE`.
- Mức thay đổi: S (mã) hoặc S+migration.
- Test cần thêm: `preferred_username="ext-5"` không sinh username `ext_5`.

### ID-008 Low, Rủi ro
- File: `S/adapters/telegram/mapping.go`.
- Evidence: `participantOf` trả `Participant{ID:"unknown", Name:"?"}` cho peer không nhận dạng được (`mapping.go:123`), `ensurePuppet` biến thành một puppet duy nhất.
- Hiện trạng: mọi người gửi không nhận dạng được gộp vào một puppet "?"; mất sender attribution. Hiếm (từ `PeerChat` không có trong sách hoặc loại peer mới).
- Đề xuất: bỏ qua/ghi log và để tin vào nhánh `isSkippable` thay vì tạo puppet dùng chung, hoặc dùng id có tiền tố theo loại peer.
- Mức thay đổi: S.
- Test cần thêm: tin có `from_id` loại lạ không tạo puppet `unknown`.

### ID-009 Low, Rủi ro
- File: `S/engine/store.go`.
- Evidence: `insertMessage` dùng `ON CONFLICT DO NOTHING` và không kiểm `RowsAffected` (`store.go:280-288`), gọi trong cùng giao dịch với `Append` (`engine.go:845`). Bảo vệ chính là lease một runner mỗi tài khoản (`store.go:113-117`, `engine.go:399-412`).
- Hiện trạng: nếu hai tiến trình chạy chồng lên nhau trong khoảng lease hết hạn mà chưa phát hiện, tin thứ hai được ghi vào Chat nhưng khóa ánh xạ bị bỏ qua: trùng tin không ánh xạ được. Chưa có bằng chứng xảy ra.
- Đề xuất: khi chèn tin mới mà `RowsAffected()==0` thì hoàn tác giao dịch (tin đã có), hoặc kiểm tra lại trước khi ghi.
- Mức thay đổi: S.
- Test cần thêm: hai runner cùng account, cùng tin: chỉ một bản trong Chat.

### ID-010 Low, Cải tiến
- File: `S/engine/control.go`, `apps/web/src/messaging/settings/bridge-settings.tsx`.
- Evidence: `AccountView` chỉ có `ID, Source, Status, LastError, Chats, SyncState, Progress` (`control.go:181-190`); `Accounts` không đọc `external_ref` (`control.go:216-218`).
- Hiện trạng: UI không cho biết đang liên kết **tài khoản ngoài nào** (ví dụ nhãn rút gọn id); chủ có hai tài khoản cùng app khó phân biệt, và khó thấy đã đăng nhập nhầm tài khoản.
- Đề xuất: thêm nhãn rút gọn không nhạy cảm (đuôi id) vào `AccountView`.
- Mức thay đổi: S.

## 6. Scenario Review (15 tình huống)

| # | Tình huống | Luồng hiện tại | Kết quả thực tế | Mong muốn | Trạng thái |
|---|---|---|---|---|---|
| 1 | Liên kết Telegram + Zalo | Hai `external_accounts` khác `source`, cùng `owner_id` | Hai tài khoản độc lập, puppet tách theo tài khoản | Giữ (đã chốt) | PASS |
| 2 | Username Telegram đổi, id giữ | Khóa theo id số | Cùng puppet; tên đổi theo app, username không lưu | Giữ | PASS |
| 3 | Username nội bộ đổi | Mention lưu `user_id` (`mention-entities.ts`, `outbox.go:227`) | Mention cũ không vỡ | Giữ | PASS |
| 4 | Telegram mention tài khoản đã liên kết | `MentionName` + cache | Đúng nếu người đó đã nhắn từ lần khởi động; ngược lại bỏ | Luôn đúng | PARTIAL (ID-002) |
| 5 | Telegram mention chưa liên kết | `MentionName` tới user chưa biết: bỏ; `@username`: bỏ entity | Text thường | Text thường, không nhầm người | PARTIAL (ID-001, ID-003) |
| 6 | Text chứa `@username` không phải entity | Server giữ text; client tự nhận | Nút mention tới user nội bộ trùng username (Telegram), tắt ở Zalo | Text thường | FAIL (ID-003) |
| 7 | Gửi từ Chat sang Telegram bằng tài khoản cá nhân | Gate chủ + `random_id` + phiên của chủ | Tin hiện bằng profile Telegram của chủ | Giữ | PASS |
| 8 | Qua Telegram Bot | Không có bridge bot | Không áp dụng | Không áp dụng | Không áp dụng |
| 9 | Zalo cá nhân / OA | Cá nhân qua sidecar; không OA | Cá nhân PASS (mention nhóm, gửi 1-1, sent_log); OA không áp dụng | Giữ | PASS / Không áp dụng |
| 10 | Avatar Telegram đổi | `PhotoID` đổi → `wantPhoto` → poll ảnh | Ảnh puppet theo app ngoài | Giữ | PASS |
| 11 | Ngắt kết nối Telegram | Giữ chat: stopped + logout; xóa: ẩn danh puppet + xóa hàng | Đúng, trừ `phone_hmac` ở nhánh giữ | Dọn đủ cả hai nhánh | PARTIAL (ID-005, ID-006) |
| 12 | Cùng identity ngoài vào user nội bộ khác | `ErrAccountTaken` | Bị chặn, có test `engine_test.go:712` | Giữ | PASS |
| 13 | Hai adapter/retry cùng event | Lease một runner, PK `external_messages`, `random_id` | Không trùng trong điều kiện bình thường; `ON CONFLICT DO NOTHING` im lặng nếu chồng lease | Hoàn tác khi trùng | PASS (ID-009 Low) |
| 14 | User nội bộ bị xóa/khóa, identity ngoài còn | Trigger khi `deleted_at` đặt: ẩn danh puppet, chuyển secret sang `external_logouts`, xóa tài khoản (`0042:122-143`). Khóa chờ xóa (`deletion_requested_at`) rồi `Erase` ngay (`privacy/deletion.go:70-90`) | Xóa sạch; trong khoảng giữa khóa và `Erase` (tức thời, có retry) runner chưa dừng vì `activeAccountIDs` chỉ xét `status` (`store.go:102`) | Giữ; cửa sổ ngắn | PASS (cửa sổ khóa: NOT VERIFIED về độ dài thực tế) |
| 15 | Puppet thành user nội bộ sau xác minh | Không có đường nâng/hợp nhất (không có UPDATE `external_source`) | Không hỗ trợ | Theo quyết định: không làm bây giờ; chỉ xét khi nhiều người dùng (mục 7) | Không áp dụng (chủ ý) |

## 7. Kiến trúc mục tiêu tối thiểu

Không thêm thành phần. Mục tiêu là đóng ba khoảng trống trong kiến trúc hiện có: (1) adapter Telegram thực thi hợp đồng `Mentioned`; (2) engine tra id → người từ DB khi cache trượt; (3) client không suy mention theo username ở chat có nguồn ngoài.

```mermaid
flowchart LR
    TG[Telegram update + Users] --> AD[Adapter: điền Entities + Mentioned]
    AD --> EN[Engine: ensureMentioned + userOf rơi về external_users]
    EN --> DB[(external_users / users)]
    EN --> IMP[ImportTx: chỉ giữ mention của member]
    IMP --> UI[Client: mention_name có id; không tự nhận @word ở chat ngoài]
```

Hướng tương lai có điều kiện (không phải lỗi, không làm bây giờ): khi số người dùng tăng và cùng một người ngoài xuất hiện ở nhiều chủ, có thể thêm lớp identity toàn cục (bảng `external_identities` khóa `(source, external_user_id)`) mà các `external_users` theo chủ trỏ vào. Điều kiện kích hoạt: có nhu cầu thật về hợp nhất danh bạ chéo chủ hoặc liên kết puppet với user nội bộ (tình huống 15). Cho tới lúc đó giữ puppet riêng theo chủ.

## 8. Data model đề xuất

Chỉ một thay đổi lược đồ đề xuất, và là tùy chọn:

- ID-007: `ALTER TABLE users ADD CONSTRAINT users_ext_prefix_check CHECK (external_source IS NOT NULL OR username !~ '^ext_') NOT VALID;` rồi `VALIDATE CONSTRAINT`. Chỉ thêm nếu kiểm dữ liệu hiện có không có vi phạm.
- ID-005: không đổi lược đồ (xử lý bằng mã). Nếu muốn ràng buộc cứng một số/một user: `UNIQUE INDEX (tenant_id, phone_hmac) WHERE phone_hmac IS NOT NULL` cần quyết định sản phẩm trước (mục 12).

Các ràng buộc đang có và đủ dùng: `UNIQUE(source, external_ref)`, `UNIQUE(account_id, external_user_id)`, `UNIQUE(user_id)`, PK `external_messages`.

## 9. Migration plan

Chỉ áp dụng nếu chọn CHECK của ID-007:

1. Phase 1 (expand): truy vấn đếm `users` có `external_source IS NULL AND username ~ '^ext_'`. Nếu bằng 0, tiếp phase 2; nếu khác 0, đổi username các hàng đó trước (ngoài phạm vi migration).
2. Phase 2: thêm CHECK `NOT VALID` (không khóa dài, tuân `lock_timeout` như mẫu các migration hiện có).
3. Phase 3: `VALIDATE CONSTRAINT` (không chặn ghi).
4. Rollback: `ALTER TABLE users DROP CONSTRAINT users_ext_prefix_check`; mã cũ không đọc ràng buộc nên không cần đảo thứ tự triển khai. Không downtime.

Các finding còn lại không đụng lược đồ.

## 10. Test plan (ưu tiên)

| Ưu tiên | Rủi ro | Test | Vị trí gợi ý |
|---|---|---|---|
| 1 | Mention nhầm người | Chat Telegram: `@word` không là nút; `mention_name` là nút; "mention me" không tô theo text | `apps/web/test/message-entities.test.tsx` |
| 1 | Mention nhầm người (adapter) | Entity `MentionName` + `Mentioned`; `@username` resolve qua users đi kèm hoặc để text | `S/adapters/telegram/mapping_test.go` |
| 1 | Mention phụ thuộc cache | Runner mới khởi động nhận mention tới puppet có sẵn trong DB và tới chủ | `S/engine/mentions_test.go` |
| 2 | Link nhầm | A giữ stopped, B kết nối cùng tài khoản: hành vi chốt theo câu hỏi ID-006 | `S/engine/engine_test.go` |
| 2 | Duplicate user/message | Hai runner cùng tài khoản/tin: một bản; `RowsAffected==0` hoàn tác | `S/engine/engine_test.go` |
| 3 | Mất sender attribution | `from_id` loại lạ không tạo puppet dùng chung | `mapping_test.go` |
| 3 | Lộ profile | Ngắt kết nối giữ chat xóa `phone_hmac`; tìm theo số không ra | `S/engine/` |
| 4 | Puppet được cấp quyền | Giữ test `chat/import_test.go:288`; thêm: username IdP `ext-5` không sinh `ext_5` | `server/internal/profile/` |
| 4 | Contract | Thêm ca mention (Mentioned + Entities) vào `S/contracttest/conformance.go` để mọi adapter phải tuân thủ | `S/contracttest/` |

## 11. Action plan ưu tiên

1. ID-003 (S): tắt tự nhận `@username` ở chat có nguồn ngoài; làm cùng đợt với ID-001 đang sửa.
2. ID-002 (S-M): Telegram điền `Mentioned` + `userOf` rơi về DB; thêm ca mention vào contract test.
3. ID-005 (S): dọn `phone_hmac` ở nhánh giữ chat; chốt chính sách trùng số.
4. ID-009 (S): hoàn tác khi `insertMessage` không chèn được.
5. ID-008, ID-007 (S): bỏ puppet `unknown`; lọc tiền tố `ext_` (kèm CHECK tùy chọn).
6. ID-004 (S): kiểm thực nghiệm một lần hành vi `@handle` ra Telegram, rồi quyết cảnh báo hay không.
7. ID-006, ID-010 (S): theo quyết định ở mục 12.

## 12. Câu hỏi chưa giải quyết

1. ID-006: khi A "Ngắt kết nối, giữ chat" thì B có được kết nối cùng tài khoản ngoài không? Đề xuất: giữ chặn (an toàn, đơn tenant ít xảy ra) và chỉ mở khi có nhu cầu thật.
2. ID-005: ràng buộc một số điện thoại chỉ một user (UNIQUE) hay chấp nhận trùng và trả "không khớp"? Đề xuất: trả không khớp, không thêm UNIQUE.
3. ID-004: cần một lần kiểm thực nghiệm trên tài khoản thử về việc Telegram tự nhận `@handle` trong text gửi từ bridge thành mention thật (không kiểm được từ mã).
4. Cửa sổ giữa "khóa tài khoản chờ xóa" và `Erase` (tình huống 14): độ dài thực tế khi `Erase` lỗi và chờ job retry chưa đo được; cần xem log vận hành nếu muốn dừng runner ngay lúc khóa.

Status: DONE
Summary: Review hoàn tất, báo cáo đã ghi. Finding: 0 Critical, 0 High, 3 Medium (ID-001 đang sửa, ID-002, ID-003), 7 Low (ID-004 tới ID-010).
