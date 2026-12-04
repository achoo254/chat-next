# Trình sửa Office của Knowledge (`kb-office`)

Knowledge trong Chat mở và sửa tệp Word, Excel, PowerPoint bằng trình sửa ranuts/document (lõi ONLYOFFICE) chạy ở tên miền
riêng `https://kb-office.hoandat.com`, nhúng bằng iframe. Trình sửa này có từ Knowledge Base cũ (`kb-next`, tài liệu gốc
`docs/office-editor.md` ở đó, spike 05/11/2026) và chuyển sang repo này ngày 03/12/2026, khi KB cũ được gỡ. Đây là trình
**sửa** của chủ tài liệu; người ngoài xem tệp qua trình xem riêng của trang chia sẻ (mục «Trình xem Office» của
[`deployment-guide.md`](./deployment-guide.md)).

<!-- Host names in this document are public addresses (// secret-approved). -->

## Phiên bản đang chạy

| | |
|---|---|
| Nguồn | fork công khai [github.com/achoo254/document](https://github.com/achoo254/document) của [ranuts/document](https://github.com/ranuts/document) (không có gói npm) |
| Bản | tag `v0.0.9-r3` của fork (commit `92f14f7fdf9b2309301f3ef89af90da5d6350a2f`) = upstream `v0.0.9` (`cf4e9a7f10fd8581740f453c33c01900e94dbfdf`) cộng một commit sửa; release `v0.0.9-r3` từ 04/12/2026 |
| Lõi | ONLYOFFICE sdkjs + web-apps 9.3.0 (build 133) đã biên dịch sẵn trong repo upstream; x2t là WebAssembly |
| Giấy phép | AGPL-3.0 (kèm Section 7 của ONLYOFFICE), xem mục AGPL |
| Trên server | `/var/www/kb-office/releases/<release>`, `current` trỏ tới bản đang chạy; giữ các bản trước để quay lại |

## Dựng

[`infra/kb-office/build-release.sh`](../infra/kb-office/build-release.sh) dựng lại đúng bản đang chạy:

```bash
bash infra/kb-office/build-release.sh /tmp/kb-office-v0.0.9-r3   # clone tag của fork, kiểm commit, pnpm build
```

Cần git, Node 24 và pnpm (corepack lấy bản theo `packageManager` của upstream). Kết quả khoảng **556 MB**, 2.600 tệp
(`fonts/` 193 MB, `web-apps/` 146 MB, `sdkjs/` 133 MB). Bản build tự đặt tên cache của service worker theo giờ build và băm của
editor đóng gói sẵn, nên trình duyệt tự bỏ cache của bản trước; không cần vá `sw.js`.

Mọi sửa đổi nằm trong mã nguồn của fork, liệt kê ở cuối `NOTICE` của tag:

| Bản | Ngày | Thay đổi |
|---|---|---|
| `r1` | 03/12/2026 | Đổi `CACHE_VERSION` trong `sw.js` để trình duyệt bỏ `/editor` đã cache kèm header cũ (vá trên bản build; từ `r3` bản build tự đổi) |
| `r2` | 03/12/2026 | `sdkjs/common/AllFonts.js`: dòng `Calibri` chỉ có kiểu thường, nên chữ Calibri đậm hoặc nghiêng (tiêu đề Word mặc định) bị vẽ bằng OpenSymbol thành ký tự lạ; trỏ cả bốn kiểu sang tệp Carlito (`["Calibri",115,0,114,0,112,0,113,0]`), chỉ đổi dòng đó vì `font_selection` tham chiếu phông theo thứ tự. `r1`, `r2` vá trên bản build, nay đã gỡ khỏi script |
| `r3` | 04/12/2026 | Đưa bản vá Calibri vào nguồn của fork (`public/sdkjs/common/AllFonts.js`); khung About (`lib/onlyoffice/guards/about-source.ts`) trỏ tới tag `v0.0.9-r3` của fork thay vì upstream; ghi chú sửa đổi trong `NOTICE` |

Nâng upstream: rebase nhánh `hoandat` của fork lên tag mới, tag `v<upstream>-r<n>`, rồi đổi `TAG`, `COMMIT` trong script và link
trong `about-source.ts` (cả test `test/e2e/vendor-branding.spec.ts`).

## Deploy

Không đi qua release của Chat (thư mục tĩnh lớn, ít đổi). Làm tay, chủ sở hữu biết trước:

```bash
bash infra/kb-office/build-release.sh /tmp/kb-office-<release>
COPYFILE_DISABLE=1 tar -C /tmp/kb-office-<release> -czf - . | .claude/skills/chat-ops-prod/scripts/prod-ssh.sh \
  'mkdir /var/www/kb-office/releases/<release> && tar -xzf - -C /var/www/kb-office/releases/<release> --no-same-owner'
# Trên server: mở thử bản mới (open-buffer -> sửa -> save -> kiểm zip, mục «Giao thức nhúng»), rồi
ln -sfn /var/www/kb-office/releases/<release> /var/www/kb-office/current
```

Quay lại: trỏ `current` về bản trước (`v0.0.9-r2` vẫn còn trên server). Đừng sửa tệp tại chỗ trong một release đã có: các bản cũ
hardlink với nhau (`cp -al`), sửa tại chỗ là đổi luôn bản cũ.

`sdkjs/common/AllFonts.js` có `Cache-Control: max-age=14400`: trong 4 giờ sau khi đổi bản, service worker mới cài có thể lấy
bản cũ từ HTTP cache của trình duyệt. Trình duyệt nào còn thấy lỗi cũ thì mở `https://kb-office.hoandat.com/` và xoá dữ liệu
trang của origin đó.

## nginx, DNS, CSP

- Server block: [`infra/kb-office/kb-office.hoandat.com.conf`](../infra/kb-office/kb-office.hoandat.com.conf), cài tay vào
  `/etc/nginx/conf.d/` (`nginx -t` rồi reload). Gốc là `/var/www/kb-office/current`; `x2t.wasm.br` gửi kèm
  `Content-Encoding: br` và không nén lại; `fonts/` (tệp không đuôi) là `font/ttf` để gzip được; `sw.js` không cache.
- Chỉ trang được phép mới nhúng được: `frame-ancestors 'self' https://kb.hoandat.com https://chat.hoandat.com` (`'self'` vì
  editor tự nhúng khung con cùng origin). `kb.hoandat.com` còn lại từ KB cũ; trang chia sẻ không chạy script nên không nhúng.
  CSP của chính editor nằm trong thẻ `<meta>` của `editor.html` (`script-src 'self' 'wasm-unsafe-eval'`, `worker-src 'self'
  blob:`); đừng thêm header CSP chặn `wasm-unsafe-eval`.
- DNS: bản ghi `A` `kb-office.hoandat.com` **proxied** về server .65, chứng chỉ origin chung `/etc/pki/nginx/server.crt`.
- Mọi URL editor tải là cùng origin: không CDN, không font ngoài.

## Trong Chat

- **Cấu hình**: `KB_OFFICE_ORIGIN=https://kb-office.hoandat.com` trong env của Chat; web nhận qua `GetKbStatus.office_origin`.
  Trống thì tệp Office chỉ có chữ đã trích và nút tải. CSP của Chat để `frame-src https:`, nên không phải sửa khi đổi origin;
  chặn ở phía editor là `frame-ancestors`.
- **Mã**: [`apps/web/src/kb/kb-office.tsx`](../apps/web/src/kb/kb-office.tsx) (modal gần kín màn hình, kín hẳn trên điện
  thoại) và `kb-office-bridge.ts` (kênh `postMessage`). Iframe chỉ tạo khi người dùng mở tệp (tải đầu 16–24 MB).
- **Kiểm origin**: chỉ đọc tin có `event.origin` đúng origin editor **và** `event.source` đúng cửa sổ iframe; gửi bằng
  `postMessage(…, origin editor)`, không bao giờ `'*'`.
- **Mở và lưu**: bytes lấy từ URL ngắn hạn (server kiểm quyền lại), gửi vào editor bằng `document:open-buffer` sau
  `document:ready`; editor không nhận token hay cookie. Lưu (`document:save` → `document:saved`) thành phiên bản mới từ
  phiên bản đã mở (`base_version` + `op_id`); có phiên bản khác chen vào thì không ghi đè, người dùng giữ bản của mình thành
  tài liệu mới hoặc lấy bản mới. Điện thoại và màn cảm ứng chỉ xem. Không hứa offline.

## Giao thức nhúng

API nhúng của upstream (`docs/embed-api.md` của tag, mã `lib/embed-api.ts`), bật bằng `?embed=1&embedOrigin=<origin trang cha>`:

- nạp: `document:open-buffer` (`ArrayBuffer`/`Uint8Array`), `document:open-file`, `document:open-url` (cần CORS);
- lưu: `document:save` → `document:saved` với `payload.file` (cùng định dạng, `targetExt` để đổi) và `payload.dirty`;
- theo dõi: `document:dirty-changed`, `document:get-state`, `document:set-readonly`; lỗi là `document:error`.

Dùng `document:dirty-changed` để biết có sửa, không dùng kích thước tệp. Ở chế độ nhúng, editor không tự lưu lịch sử vào
IndexedDB của nó.

## Dung lượng và offline

- Tải lần đầu (Chromium, bộ nhớ đệm trống): docx 16,1 MB, xlsx 15,2 MB, pptx 17,4 MB trên dây; 24,2 MB khi service worker
  của editor tải sẵn vỏ cả ba trình. Mở lại khi đã có cache: vài KB. Tệp lớn nhất là x2t (6,9 MB brotli, 42,1 MB giải nén).
- Service worker của editor có cache `document-editor-core-<build>` và `document-editor-runtime-<vendor>`; chỉ có những gì đã
  dùng, nên offline chỉ chắc với loại tệp đã mở khi có mạng. Chế độ riêng tư chặn service worker thì mỗi lần mở chờ 15 giây.
- x2t khai báo 283 MB bộ nhớ ban đầu (tối đa 2 GB): máy yếu và điện thoại có thể không mở được tệp lớn.

## AGPL

- Giữ nguyên `LICENSE` và `NOTICE` (phục vụ ở `/LICENSE`, `/NOTICE`) và phần About của editor (bản quyền, giấy phép, link mã
  nguồn upstream). Bản build tự ghi `/build-identity.json`.
- Bản đang chạy **có sửa** (mục «Dựng»): `NOTICE` ghi nội dung, ngày sửa và nơi có mã đã sửa (Section 5a).
- Section 13: khung About của editor trỏ tới tag `v0.0.9-r3` của fork công khai, đúng mã của bản đang chạy (đã kiểm trên prod
  04/12/2026); `/build-identity.json` ghi commit `92f14f7`.
- Giao diện, icon của ONLYOFFICE theo CC BY-SA 4.0; không dùng tên, logo ONLYOFFICE để quảng bá (Section 7e). Upstream đã bỏ
  logo ONLYOFFICE (04/2026); ONLYOFFICE không đồng ý; dùng bản build này là kế thừa lựa chọn đó.
- Chat chỉ nhúng qua iframe và nhắn tin, không trộn mã editor vào bundle, nên mã Chat không bị AGPL kéo theo.

## Rủi ro

- Một người duy trì, ra bản liên tục, chưa có 1.0: ghim theo commit, nâng có chủ đích và thử lại open → sửa → save mỗi lần.
- Tải đầu 16–24 MB trên mạng chậm; chỉ nạp khi người dùng mở tệp.
- Docx tạo bằng công cụ lạ (theme có font Đông Á trống) có thể hiện tiêu đề thành ký tự lạ; gặp với tệp Word thật thì báo
  upstream kèm tệp mẫu.
