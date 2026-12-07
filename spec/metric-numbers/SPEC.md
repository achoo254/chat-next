# Đọc số trong tin báo cáo (bảng số liệu)

Đặc tả dùng chung cho bộ đọc của máy chủ (`server/internal/metrics/reader`) và bản TypeScript (`packages/core/src/metric-numbers`) mà web dùng để
xem trước khi đánh dấu số ([ADR 0036](../../docs/adr/0036-metric-boards.md)). Hai bản phải cùng pass [`test-vectors.json`](./test-vectors.json);
đổi quy tắc là đổi cả hai bản và bộ vector trong cùng một thay đổi. Số trong vector đều là số giả.

Từ 07/12/2026 bảng số liệu chỉ đọc tin của nhóm chat ([ADR 0044](../../docs/adr/0044-intel-bot-and-lean-knowledge.md)): mọi văn bản được đọc là
một tin đã gửi, nên ngày chốt số luôn tính theo ngày gửi. Nguồn tệp, webhook và nhập tay đã bỏ, cùng cách đọc văn bản mẫu chưa gửi của chúng.

## Số

Một dòng được đọc từ trái sang phải; mỗi số cho giá trị thập phân chuẩn (`-1234.5`: không số 0 thừa ở đầu, không số 0 thừa ở phần lẻ, không `-0`)
và đơn vị chuẩn.

- Số bắt đầu bằng chữ số, hoặc dấu `+`, `-`, `−` liền trước chữ số; ký tự ngay trước nó không phải chữ cái hay chữ số (`T11`, `5G` không phải số).
- Phần số gồm chữ số và `.`, `,` nằm giữa hai chữ số.
  - Có cả `.` và `,`: dấu viết sau cùng là dấu thập phân, dấu kia tách nghìn (`1.234,5` = 1234,5).
  - Chỉ `.`: một dấu chấm theo sau đúng ba chữ số, hoặc nhiều dấu chấm, là tách nghìn (`1.234` = 1234); còn lại là dấu thập phân (`1.5`).
  - Chỉ `,`: một dấu phẩy là dấu thập phân theo cách viết tiếng Việt (`1,234` = 1,234); nhiều dấu phẩy là tách nghìn.
  - Nhóm tách nghìn phải đủ ba chữ số; sai thì không phải số (`1.23.4`).
- Ngày và giờ không phải số: cả cụm chữ số nối bằng `/` hoặc `:` bị bỏ (`11/2026`, `23/11–30/11`, `08:30`). Chữ số đứng ngay sau `/` mà trước
  `/` là chữ cái hay chữ số là đuôi của một kỳ, không phải số (`2026` trong `T3/2026`, `Q4/2026`).
- Dấu đánh số đầu dòng (`1.` có khoảng trắng sau, `2)`) không phải số.
- Đơn vị đứng liền sau hoặc sau đúng một khoảng trắng, và không dính chữ cái phía sau: `%`; `k`; `tr`, `triệu` (chuẩn `tr`); `tỷ`, `tỉ` (chuẩn
  `tỷ`). So sánh sau khi chữ thường và chuẩn hoá NFC. Số dính chữ cái khác không phải số.

## Nhãn

Nhãn của số (anchor) là chữ trước số đầu tiên của dòng; nhãn khối (block) là dòng tiêu đề gần nhất phía trên. Cả hai qua cùng một phép chuẩn
hoá: NFC, chữ thường, mọi ký tự không phải chữ cái, dấu kết hợp, chữ số hay khoảng trắng (emoji, dấu đầu dòng, dấu câu, mũi tên) thành khoảng
trắng, bỏ mọi từ có chữ số (`T11`, `11/2026`), gộp khoảng trắng. Nhờ vậy nhãn không đổi giữa các kỳ.

## Tiêu đề

Một dòng là tiêu đề khi nó không có số nào, không bắt đầu bằng dấu đầu dòng (`•`, `◦`, `▪`, `▫`, `‣`, `·`, `●`, `○`, `■`, `□`, `►`, `▸`, `▶`, `➤`,
`➢`, `→`, `–`, `—`, hoặc `-`, `*`, `+` có khoảng trắng theo sau), có ít nhất ba chữ cái, và: bắt đầu bằng `#`, kết thúc bằng `:`, có từ 60% chữ
cái là chữ hoa, viết hoa toàn bộ chữ cái trước dấu `(` đầu tiên (ít nhất ba chữ cái) mà không có `:` nằm ngoài ngoặc (`🔧 DỊCH VỤ (hôm qua)`),
hoặc nêu một kỳ (mục dưới). Tiêu đề vì thế không được chứa số ngoài ngày tháng (`Quý 4` không năm là số; viết `Quý 4/2026` hay `Q4`).

## Kỳ

Kỳ tìm trong tiêu đề (chữ thường, NFC), thử theo thứ tự, lấy mẫu đầu tiên khớp; mẫu khớp mà ngày không hợp lệ thì không có kỳ:

1. Khoảng `23/11–30/11` (nối bằng `-`, `–`, `—`, `đến`, `tới`; năm có thể ở đầu hoặc cuối): kỳ ngày, bắt đầu ngày đầu. Chỉ đầu cuối có năm mà
   ngày đầu muộn hơn ngày cuối thì ngày đầu thuộc năm trước.
2. Ngày `30/11/2026`: kỳ ngày.
3. Quý `quý 4/2026`, `Q3 2026`, `quý 4 năm 2025`, hoặc không năm `Q4`: kỳ quý, bắt đầu tháng đầu quý.
4. Tháng có năm `tháng 11/2026`, `T10/2026`, `11/2026`: kỳ tháng.
5. Tháng không năm `tháng 12`, `T12`.
6. Ngày không năm `02/12`.

Thiếu năm thì lấy năm của thời điểm tin; nếu như vậy kỳ rơi sau thời điểm tin thì lấy năm trước.

## Mẫu

Mẫu học từ một tin mẫu và các số được đánh dấu. Mỗi số thành một trường: nhãn (chữ trước số đầu tiên của dòng), khối (nhãn tiêu đề gần nhất phía
trên), thứ tự của số trong dòng, đơn vị tin mẫu ghi, và tên hiển thị: nhãn của chữ nằm giữa số liền trước và nó (`ròng` trong
`Huỷ: 0 → ròng +0`), rỗng thì lấy nhãn dòng. Tên hiển thị không dùng để khớp; khớp vẫn theo nhãn, khối và thứ tự.

- **Tiêu đề tin**: nhãn của dòng đầu tiên có chữ của tin mẫu. Mẫu có tiêu đề chỉ đọc tin có cùng tiêu đề; tiêu đề khác là `ignored`. Với mẫu có
  tiêu đề, mọi trường là tuỳ chọn: thiếu dòng thì trường đó không có giá trị; không tìm thấy trường nào là `unmatched` (thiếu mọi nhãn); còn
  lại là `read`. Mẫu lưu trước khi có tiêu đề (không có tiêu đề) giữ cách cũ: mọi trường bắt buộc, không có trường nào là `ignored`, thiếu
  một phần là `unmatched` kèm nhãn thiếu.
- **Kỳ của tin**: phần đầu tin là các dòng trước dòng đầu tiên có số. Dòng đầu tiên của phần đầu có ngày đủ `dd/mm/yyyy` (đứng riêng hoặc trong
  một khoảng) và có chữ đầu là `Kỳ`, không có thì dòng đầu tiên có ngày đủ, cho ngày chốt số của tin. Một ngày là chính ngày đó
  (`🗓️ Kỳ: Hôm qua (14/03/2026)` là 14/03/2026). Một khoảng thì số tính đến hôm trước ngày gửi tin (ngày giờ Việt Nam), có thể muộn hơn ngày
  cuối khoảng: lấy ngày muộn hơn giữa ngày cuối khoảng và hôm trước ngày gửi, nhưng không bao giờ sau hôm trước ngày gửi, tức luôn là hôm
  trước ngày gửi. Báo cáo tuần gửi thứ Hai 30/11 với `Kỳ: Tuần qua (22/11/2026 - 28/11/2026)` là 29/11/2026; báo cáo tuần gửi 02/11 với
  khoảng 25/10–31/10 là 01/11 (số cộng dồn đã sang tháng mới); báo cáo tháng gửi 01/12 với khoảng 01/11–30/11 là 30/11.
- **Kỳ của giá trị**: tiêu đề khối không nêu kỳ thì giá trị lấy ngày chốt số của tin. Tiêu đề khối nêu kỳ (`DT THEO DỊCH VỤ (cộng dồn
  T12/2026)`, `KPI THÁNG 11/2026`) mà kỳ đó (cả khoảng, cả tháng, cả quý) chứa ngày chốt số thì giá trị vẫn lấy ngày chốt số, để báo cáo
  ngày nào ghi điểm của ngày đó. Kỳ của khối chỉ thắng khi tin không có ngày chốt số hoặc ngày đó nằm ngoài kỳ của khối (báo cáo tháng 12 có
  một khối về tháng 11): khi ấy giá trị lấy kỳ của khối (khoảng thì ngày đầu). Không có cả hai thì không có kỳ.

## Quy đổi đơn vị

Đơn vị có số mũ: không đơn vị 0, `k` 3, `tr` 6, `tỷ` 9; đơn vị khác của chỉ số (đếm, như `đơn`) tính 0. Quy đổi là dời dấu thập phân, không làm
tròn. `%` chỉ đổi sang `%`; chỉ số `%` nhận số không đơn vị như phần trăm. Số không đơn vị lấy đơn vị đã thấy ở tin mẫu.

## Gióng kỳ

Ngày bắt đầu kỳ của chỉ số chứa một ngày: `day` chính ngày đó, `week` thứ Hai của tuần, `month` ngày 1, `quarter` ngày 1 tháng đầu quý, `point`
giữ ngày. Không có kỳ trong tiêu đề khối hay phần đầu tin thì máy chủ lấy ngày của tin (giờ Việt Nam), riêng `point` lấy đúng thời điểm tin.
