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
| Nguồn | [github.com/ranuts/document](https://github.com/ranuts/document), không có gói npm |
| Bản | tag `v0.0.9`, commit `cf4e9a7f10fd8581740f453c33c01900e94dbfdf`, bản vá `r2` → release `v0.0.9-r2` |
| Lõi | ONLYOFFICE sdkjs + web-apps 9.3.0 (build 133) đã biên dịch sẵn trong repo upstream; x2t là WebAssembly |
| Giấy phép | AGPL-3.0 (kèm Section 7 của ONLYOFFICE), xem mục AGPL |
| Trên server | `/var/www/kb-office/releases/<release>`, `current` trỏ tới bản đang chạy; giữ các bản trước để quay lại |

## Dựng và vá

[`infra/kb-office/build-release.sh`](../infra/kb-office/build-release.sh) dựng lại đúng bản đang chạy:

```bash
bash infra/kb-office/build-release.sh build /tmp/kb-office-v0.0.9-r2   # clone tag, kiểm commit, pnpm build, vá
```

Cần git, Node 24 và pnpm (corepack lấy bản theo `packageManager` của upstream). Kết quả khoảng **556 MB**, 2.600 tệp
(`fonts/` 193 MB, `web-apps/` 146 MB, `sdkjs/` 133 MB). Script chạy các bản vá dưới đây; mỗi bản vá kiểm đúng chuỗi nó đổi
và dừng nếu không khớp, nên nâng upstream thì phải xem lại từng bản vá chứ không vá mù.

| Bản | Ngày | Thay đổi |
|---|---|---|
| `r1` | 03/12/2026 | Đổi `CACHE_VERSION` trong `sw.js` để trình duyệt bỏ `/editor` đã cache kèm header cũ |
| `r2` | 03/12/2026 | `sdkjs/common/AllFonts.js`: dòng `Calibri` chỉ có kiểu thường, nên chữ Calibri đậm hoặc nghiêng (tiêu đề Word mặc định) bị vẽ bằng OpenSymbol thành ký tự lạ; trỏ cả bốn kiểu sang tệp Carlito (`["Calibri",115,0,114,0,112,0,113,0]`), chỉ đổi dòng đó vì `font_selection` tham chiếu phông theo thứ tự. Kèm `CACHE_VERSION`, `VENDOR_VERSION` mới và ghi chú sửa đổi vào `NOTICE` |

`build-release.sh patch <thư mục>` chỉ chạy phần vá trên một bản build chưa vá. Ngày 03/12/2026 đã kiểm: vá bản `v0.0.9` trên
server ra `sw.js` và `AllFonts.js` giống từng byte bản `v0.0.9-r2` đang chạy. Sửa thêm bản vá thì tăng `REVISION` và
`CACHE_VERSION` trong script cùng lúc.

## Deploy

Không đi qua release của Chat (thư mục tĩnh lớn, ít đổi). Làm tay, chủ sở hữu biết trước:

```bash
bash infra/kb-office/build-release.sh build /tmp/kb-office-<release>
rsync -rlz /tmp/kb-office-<release>/ <alias>:/var/www/kb-office/releases/<release>/
# Trên server: mở thử bản mới (open-buffer -> sửa -> save -> kiểm zip, mục «Giao thức nhúng»), rồi
ln -sfn /var/www/kb-office/releases/<release> /var/www/kb-office/current
```

Quay lại: trỏ `current` về bản trước. Bản vá nhỏ có thể làm như `r1`, `r2`: `cp -al` bản trước sang tên mới (hardlink) rồi
**ghi tệp sửa thành inode mới** (ghi ra tệp tạm rồi `mv`), không sửa tại chỗ, kẻo đổi luôn bản cũ.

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
- Bản đang chạy **có sửa** (mục «Dựng và vá»): `NOTICE` ghi nội dung, ngày sửa và nơi công bố bản vá (Section 5a); bản vá công
  khai trong repo public này dưới dạng script áp lên đúng commit upstream.
- **Còn mở:** About vẫn trỏ tới mã nguồn upstream, chưa trỏ tới bản đã sửa (Section 13 muốn người dùng qua mạng lấy được mã
  của đúng bản đang chạy). Hai bản vá chỉ đổi dữ liệu bảng phông và tên cache; nếu cần chặt hơn thì fork public upstream và
  đổi link About.
- Giao diện, icon của ONLYOFFICE theo CC BY-SA 4.0; không dùng tên, logo ONLYOFFICE để quảng bá (Section 7e). Upstream đã bỏ
  logo ONLYOFFICE (04/2026); ONLYOFFICE không đồng ý; dùng bản build này là kế thừa lựa chọn đó.
- Chat chỉ nhúng qua iframe và nhắn tin, không trộn mã editor vào bundle, nên mã Chat không bị AGPL kéo theo.

## Rủi ro

- Một người duy trì, ra bản liên tục, chưa có 1.0: ghim theo commit, nâng có chủ đích và thử lại open → sửa → save mỗi lần.
- Tải đầu 16–24 MB trên mạng chậm; chỉ nạp khi người dùng mở tệp.
- Docx tạo bằng công cụ lạ (theme có font Đông Á trống) có thể hiện tiêu đề thành ký tự lạ; gặp với tệp Word thật thì báo
  upstream kèm tệp mẫu.
