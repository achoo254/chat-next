# ADR 0038: Quyền của AI trong phiên chat, đặt và áp dụng trên máy của chủ

Trạng thái: **đã chấp nhận** (04/12/2026). Phần máy và giao diện đã lên prod từ tunelo 3.75.0; review bảo mật độc lập sau đó tìm ra các lỗi đã sửa trong 3.76.0, nên bản này mới là bản nên dùng. Đã nghiệm thu trên Mac, PC và điện thoại (10/12/2026). Bổ sung cho
[ADR 0032](./0032-reply-assistant-contact-profiles.md).

## Bối cảnh

Panel «Hỏi AI» mở một phiên AI ngay trong chat. Trước đây phiên đó theo chế độ quyền chung của máy, nên một máy đặt `bypassPermissions` cho AI
Agent cũng cho phiên chat chạy lệnh không hỏi, trong khi nội dung chat (kể cả tin của người khác) là chữ lạ đi vào AI. Chủ cần chọn AI trong chat được
làm tới đâu, mà không phải tin vào lời dặn trong prompt.

## Quyết định

- **Quyền đặt và áp dụng trên máy, không phải server.** Server không nhận đường dẫn, danh sách thư mục hay mức quyền; tệp `config.json` của máy giữ
  `scope`, `action`, `folders`, `mcp`, `blockedFolders` và được đọc như dữ liệu không tin cậy (giá trị lạ về mặc định an toàn). Cài đặt đi qua
  kết nối mã hoá đầu cuối giữa web và máy (`chatAccessGet/Set/State`).
- **Ba phạm vi** (Chỉ chat, Thư mục đã chọn là mặc định, Toàn máy) **và ba mức hành động** (Chỉ đọc; Hỏi trước là mặc định; Không hỏi). «Không hỏi» chỉ đi
  với Toàn máy, không hiện trên macOS khi chưa có sandbox, và không bao giờ dùng được khi chat đang «Đẩy tin vào phiên».
- **Quyền hiệu lực tính ở một chỗ** (`effectiveAccess`): quyền của máy ∩ chat ∩ đẩy tin ∩ giới hạn của nhà cung cấp AI ∩ hệ điều hành. Mọi đường mở
  phiên đi qua hàm này; quyền của chat không bao giờ rộng hơn máy, kể cả khi frame gửi thẳng tới máy.
- **Chặn bằng hook `PreToolUse` của adapter** (`session-gate.ts`), không bằng lời dặn: hook từ chối hoặc đẩy sang thẻ duyệt giữ nguyên dưới
  `bypassPermissions`, quy tắc cho phép sẵn và `allowed-tools` của skill. Phiên chat tắt mọi hook chạy lệnh của người dùng, repo và skill (hook của repo
  không chạy kể cả khi repo được tin cậy).
- **Thư mục bí mật luôn đóng**; chủ chỉ thêm được thư mục đóng, không tắt được danh sách mặc định. MCP ngoài tunelo mặc định tắt, bật từng cái, duyệt từng
  lần gọi, và tắt hẳn ở «Chỉ đọc». Ghi vào tệp trí nhớ của Claude luôn qua thẻ duyệt.
- **Mỗi chat gắn tối đa một repo trên mỗi máy** (mặc định không gắn). Gắn = tạo phiên của chat trong repo, phiên cũ được lưu trữ; máy từ chối repo ngoài
  quyền. Cấu hình repo (CLAUDE.md, skill) chỉ nạp khi chủ đã chọn nạp cho thư mục đó bằng cơ chế tin cậy sẵn có.
- **Đổi quyền áp dụng ngay:** siết thì dừng lượt, tác vụ nền và thẻ đang chờ, xoá quyền «cho phép trong phiên»; nới thì có từ tin sau. Thiết bị không đổi
  được chế độ quyền của phiên chat và phiên chat không mở bằng terminal.
- **Tunelo cũ không giữ được các giới hạn này.** Web hiện lời nhắc cập nhật cho máy dưới 3.75.0 (`AGENT_CHAT_ACCESS`) và không mở mục quyền cho máy đó.

## Hệ quả và giới hạn đã biết

- **Hàng rào thư mục không tuyệt đối khi không có sandbox.** Trên Windows và Linux, và trên macOS cho tới khi có sandbox, hàng rào là kiểm đường dẫn mà lời gọi
  nêu ra; một lệnh vẫn có thể chạm thư mục khác qua chương trình nó chạy. Vì vậy «Không hỏi» bị giới hạn ở Toàn máy và giao diện nói rõ điều này.
- **Sandbox macOS (tunelo 3.90.0):** phiên chat ở «Không hỏi» chạy `claude` dưới `sandbox-exec`, lớp chặn đọc và ghi của thư mục giữ thông tin
  đăng nhập (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `.codex`, `.config/gh`, `.tunelo`, ENV production trên iCloud, hai ổ mã hoá `/Volumes/ENV-PROD` và `/Volumes/ENV-WORK`), thư mục cấu hình tunelo
  (trừ thư mục phiên chat, thư mục đăng nhập của tài khoản Claude đang dùng, và cấu hình tunelo khi MCP của tunelo chạy như tiến trình con) và thư mục
  chủ đóng, cho mọi tiến trình con (script, `python -c`). Sandbox riêng của Claude Code bị tắt cho phiên đó vì không lồng được. Không dựng được sandbox
  thì phiên quay về «Hỏi trước». Chỉ phiên «Không hỏi» mang lớp này. Giới hạn đã biết: `~/.claude` và keychain vẫn mở vì Claude cần để chạy; giới hạn
  «Thư mục đã chọn» vẫn chỉ kiểm trên đường dẫn (nhưng «Không hỏi» chỉ đi với Toàn máy).
- **Quyền riêng của từng chat** (tunelo 3.89.0, 09/12/2026) đi cùng đường mã hoá đầu cuối web → máy (`ChatAccessSet.chat`), không cần server: máy giữ
  trong `config.json` (`chatAccess.chats`, theo mã chat, tối đa 500 chat), chỉ hẹp hơn quyền máy (phạm vi, hành động, bớt thư mục, bớt MCP) và
  `effectiveAccess` cắt lại mỗi lần mở phiên. Một chat không thu hẹp gì thì trở về theo máy. Ô repo chỉ liệt kê dự án nằm trong quyền riêng này.
- **«Hỏi trên máy»** (Q1): thẻ trả lời đưa prompt cho repo vào ô hỏi của panel, chủ đọc rồi gửi; câu trả lời của panel có nút «Dùng cho thẻ gợi ý» đưa
  về ô bối cảnh của thẻ để phân tích lại. Thẻ tự động vẫn chỉ đọc; chỉ panel chạy trong repo.
- **Phiên mới mở trong repo chưa mang cờ tắt trí nhớ** của phiên cũ, vì giao diện chưa biết cờ này.
- **Đường dẫn so theo file system, không theo chuỗi** (symlink được theo, hoa thường bỏ trên macOS và Windows). Một tìm kiếm (Grep, Glob, LS) với gốc chứa thư mục đóng bị từ chối, vì nó sẽ đọc cả thư mục đó. «Chỉ đọc» chỉ cho các tool đã gọi tên là tool đọc; tool chưa biết bị chặn (và bị hỏi ở «Hỏi trước»). Các tool ghi của chính tunelo (gửi tin, gửi file, lưu hoặc sửa ghi chú Knowledge Base, mở tunnel, gỡ máy liên kết, trình duyệt của tunelo) cũng bị chặn hẳn ở «Chỉ đọc», không còn hiện thẻ duyệt; tool đọc, `chat_search_sessions` và `kb_remember` (trí nhớ của AI) vẫn dùng được. Muốn AI ghi thì chọn «Hỏi trước».
- Repo đã gắn được kiểm lại **mỗi lần mở phiên**, không chỉ lúc gắn: siết quyền rồi gửi tin thì bị từ chối thay vì chạy tiếp trong repo.
- Mỗi lần web đặt quyền, máy ghi nhật ký `chat_access` (mức, không có đường dẫn). Không có bước xác nhận riêng trên máy khi nới quyền: chủ chọn tiện lợi (05/12/2026). Với cùng lý do, `chat_search_sessions` vẫn mở ở mọi mức quyền.
- Cờ và thứ tự kiểm tra của Claude Code có thể đổi theo phiên bản: giữ các test với `claude` thật (`chat-session-real-claude.test.ts`) trong CI.
- Lùi tunelo về bản trước **bỏ** các giới hạn, nên sửa tiến thay vì lùi.
