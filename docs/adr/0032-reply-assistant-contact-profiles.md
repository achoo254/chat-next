# ADR 0032: Trợ lý trả lời và hồ sơ Danh bạ

Trạng thái: **đã chấp nhận** (29/11/2026).

## Bối cảnh

Người dùng trả lời tin công việc Telegram ngay trong Chat. Để trả lời đúng, họ phải nhớ người hỏi là ai, đọc lại bối cảnh và tra dữ kiện ở nhiều
nơi (GitLab, hệ thống quản trị, ghi chú). Server không được giữ khoá của các nguồn đó, cũng không trả phí AI thay người dùng.

## Quyết định

- **Chỉ chạy khi chủ mở chat, và chỉ với Telegram.** Không có hàng đợi hay vòng chạy nền gọi AI. Chat Zalo và chat ẩn với AI bị server từ chối
  (`server/internal/replyassist/rules.go`), không chỉ bị web ẩn nút.
- **AI chạy ở máy tunelo mà web chọn, bằng tài khoản Claude của máy đó.** Web gửi frame `ChatAnalyze` mã hoá đầu cuối; máy gọi `BeginChatAnalysis`,
  chạy một lượt `claude -p`, rồi gọi `PutChatAnalysis`. Server giữ kết quả để mọi thiết bị xem lại được khi máy tắt. Bản máy tối thiểu là tunelo 3.44.0.
- **AI không bao giờ gửi tin.** Bấm nháp chỉ đưa chữ vào ô soạn; người dùng tự gửi.
- **Lượt chạy chỉ có công cụ đọc, theo danh sách tên cố định.** Vé MCP chỉ đọc của tunelo từ chối mọi tool ngoài danh sách (không suy từ danh sách
  tool ghi); Claude Code chạy không có tool sẵn có, không nạp cấu hình người dùng hay dự án, và chỉ dùng MCP của lượt đó. Tin nhắn là dữ liệu không
  tin cậy: hàng rào là danh sách tool, không phải lời dặn cho AI.
- **MCP OneDash khai không kèm token thì Claude Code gọi thẳng** bằng đăng nhập của chính nó, nên không qua vé của tunelo. Lượt đó có thêm hàng rào
  (`apps/agent/src/mcp/read-only-hooks.ts`, `providers/claude/gated-run.ts`):
  - Claude chỉ thấy các tool đọc trong danh sách cố định và nạp schema dần qua ToolSearch. Nạp hết tool của 6 máy chủ làm request đầu nặng 5,6 MB;
    cách này còn 13 KB.
  - Hook HTTP gọi về service của tunelo: chỉ cho phép đúng tool, đếm chung số lượt gọi, che bí mật và cắt kết quả trước khi AI đọc. Hook hỏng hay kết
    quả chưa lọc thì dừng lượt chạy.
  - Prompt chỉ được gửi khi mọi máy chủ đã kết nối, vì Claude Code chép nguyên văn lỗi kết nối vào request đầu, nơi hook không lọc được.
  - Cần Claude Code từ 2.1.330 (đã kiểm 2.1.330–2.1.332). Không đủ điều kiện hoặc máy chủ lỗi thì chạy không có máy chủ đó và ghi nguồn thiếu.
  - Giới hạn: hướng dẫn, mô tả và schema do máy chủ OneDash khai không được lọc.
- **Khoá công việc ở lại máy.** Người dùng tự chọn thư mục khoá (`tunelo work-credentials set <thư mục>`); `work-facts.json` trong đó khai nguồn và
  tên biến, không chứa giá trị. Code không ghi cứng nguồn hay đường dẫn nào. Server chỉ nhận một cờ có/không (`machines.work_credentials`); máy
  không có cờ không được chạy phân tích.
- **Chọn model theo mức cần thiết:** Opus cho "Phân tích kỹ", người hỏi là sếp hoặc chat mức `now`, khi còn lượt; còn lại dùng Sonnet. Mặc định
  60 lượt mỗi ngày (giờ Asia/Saigon), trong đó tối đa 15 lượt Opus; sửa được trong cài đặt và do server đếm.
- **Hồ sơ Danh bạ tách khỏi `contacts`.** `contacts` quyết định quyền riêng tư; `contact_profiles` là ghi chú riêng của chủ, gắn với từng tài khoản
  Telegram hoặc Zalo. Không nối danh tính giữa hai app. AI chỉ bổ sung hồ sơ và việc còn mở cho người Telegram đã có trong Danh bạ.
- **Ẩn chat với AI có tác dụng cả với những gì AI đã rút ra từ chat đó.** Phân tích và kết quả nháp bị xoá. Hồ sơ ghi các chat nguồn của tóm tắt và
  chủ đề: khi một chat nguồn đang ẩn, chúng không được gửi cho AI và AI không sửa chúng; chủ vẫn xem được, bỏ ẩn thì dùng lại. Xoá một chat đang ẩn
  không mở lại chúng cho AI. Việc còn mở của chat
  đã ẩn cũng không được gửi. Không truy được chat khác mà AI đọc thêm trong một lượt.
- **Yêu cầu phân tích lại khi chưa có tin mới sẽ thay bản cũ.** Lượt bắt đầu trước khi bản đang lưu được ghi thì bị bỏ khi về muộn, trừ khi nó là
  lượt phân tích kỹ và bản đang lưu thì không.
- **Nhắc việc quá hạn và cảnh báo trần không dùng AI**: server gửi theo thời gian qua chat của bot hệ thống.

## Phương án đã bỏ

- Chạy AI ở server: server phải giữ khoá công việc và trả phí AI.
- Chạy sẵn cho mọi tin đến: tốn hạn mức cho những tin chủ không đọc.
- Nối người Telegram với người Zalo: dễ gộp nhầm và làm lộ ngữ cảnh giữa hai app.

## Hệ quả

- Nội dung công việc trong phân tích được lưu ở server, có giới hạn, và đi qua Anthropic bằng tài khoản Claude của máy
  ([danh mục dữ liệu](../privacy/data-inventory.md)).
- Không có máy online đã cấu hình khoá thì chỉ xem được bản đã lưu.
- Một nguồn lỗi không chặn phân tích; kết quả ghi rõ nguồn nào thiếu.
- `PutChatAnalysis` cần location nginx riêng với body 128 KiB; cài qua deploy bằng root.
