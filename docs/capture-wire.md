# Giao thức `tunelo` ↔ `tunelo-capture`

`tunelo` khởi chạy `tunelo-capture` làm tiến trình con và nói chuyện qua stdin/stdout của nó: **một đối tượng JSON mỗi dòng**, lệnh đi vào stdin,
sự kiện đi ra stdout. Chỉ tiến trình cha giữ hai đầu ống. Không có ảnh nào đi trên ống: ảnh là tệp PNG trong thư mục `--out`.
Quyết định: [ADR 0031](./adr/0031-screen-capture.md). Mã: `apps/capture/src/wire.rs`.

## Khởi chạy

```
tunelo-capture --out <thư mục ảnh> [--lang vi|en|zh-CN] [--hotkey "Ctrl+Alt+A"]
```

- `--out`: nơi ghi ảnh (`capture-<ms>.png`); `tunelo` đọc rồi chuyển vào lịch sử mã hoá của nó.
- `--lang`: ngôn ngữ chữ trên lớp phủ (mặc định tiếng Việt). `tunelo` truyền ngôn ngữ Chat dùng lần gần nhất khi xin chụp
  (`lang` trong `capture.json`), chưa có thì locale của hệ điều hành.
- `--hotkey`: phím tắt toàn cục mở chụp; chuỗi rỗng là tắt.
- Đóng stdin (tunelo thoát) thì tiến trình thoát.

## Lệnh (stdin)

| Lệnh | Trường | Ý nghĩa |
|---|---|---|
| `capture_interactive` | `id`, `origin`: `hotkey` \| `chat` \| `ai` | Lớp phủ trên mọi màn hình; người dùng kéo vùng, chú thích, bấm một nút. `origin` quyết định chữ của nút chính: Gửi, Thêm vào khay, Gửi cho AI. |
| `capture_screen` | `id`, `display`: số hoặc `null` (màn hình chính) | Chụp nguyên một màn hình, không giao diện. `tunelo` phải hỏi người dùng trước (chính sách MCP). |
| `list_displays` | `id` | Danh sách màn hình. |
| `set_hotkey` | `capture` | Đổi phím tắt (`"Ctrl+Alt+A"`; rỗng là tắt). |
| `set_chat_hotkey` | `capture` | Phím tắt toàn cục thứ hai, giữ khi có trang Chat đang mở (`"Alt+S"`; rỗng là nhả). Mở lớp phủ với `origin` là `chat`, `id` rỗng. Trả lời bằng `chat_hotkey`. |
| `set_lang` | `lang`: `vi` \| `en` \| `zh-CN` | Ngôn ngữ lớp phủ từ lần mở sau, kể cả phím tắt. `tunelo` gửi trước `capture_interactive` khi `CaptureRequest` có `lang` (ngôn ngữ Chat đang hiển thị) và lưu vào `capture.json`. |
| `quit` | | Thoát. |

## Sự kiện (stdout)

| Sự kiện | Trường | Khi nào |
|---|---|---|
| `ready` | `version` (của tunelo-capture), `wire` (số phiên bản giao thức, hiện là 2; từ 2 có `set_chat_hotkey`), `hotkey` (đã đăng ký, rỗng nếu không) | Ngay khi khởi chạy. |
| `opened` | `id` (rỗng nếu do phím tắt) | Lớp phủ đã hiện trên các màn hình (sau `capture_interactive` hoặc phím tắt). |
| `captured` | `id` (rỗng nếu do phím tắt), `origin`, `action`: `main` \| `ask_ai` \| `copy` \| `save`, `file`, `width`, `height` | Có ảnh. Ảnh luôn đã nằm trong clipboard; `save` thì `file` nằm trong thư mục Pictures. |
| `cancelled` | `id` | Người dùng đóng lớp phủ (Esc, chuột phải, nút ×). |
| `displays` | `id`, `displays`: `[{index, name, width, height, primary}]` | Trả lời `list_displays`. |
| `chat_hotkey` | `hotkey` (đang giữ; rỗng nếu đã nhả hoặc ứng dụng khác chiếm) | Trả lời `set_chat_hotkey`. |
| `error` | `id`, `code`, `message` | `code`: `hotkey_taken`, `no_display`, `busy` (đang có lớp phủ), `capture_failed`, `bad_command`. Dòng lệnh sai không được lặp lại trong `message`. |

## Lớp phủ

- Kéo theo hướng bất kỳ để chọn vùng (nhỏ hơn 6 px là bấm, không phải vùng); kéo ra ngoài vùng là chọn lại, khi chưa vẽ gì.
- Con trỏ là dấu chữ thập khi chưa có vùng và trong lúc đang kéo (chọn vùng hoặc vẽ); thả chuột ra là về mũi tên thường.
- Hai thanh quanh vùng chọn. **Cột bên phải** (căn đáy vùng): Khung, Mũi tên, Bút, Chữ, Làm mờ · 4 màu · Hoàn tác. **Thanh dưới** (lên trên khi
  không đủ chỗ): Sao chép, Lưu, Hỏi AI (trừ khi AI tự chụp), nút chính, ×. Cột hết chỗ bên phải thì sang trái, rồi cạnh thanh dưới, cuối cùng mới
  nằm trong vùng; hai thanh không đè nhau. Bấm vào khe giữa các nút không làm gì.
- Phím: Esc bỏ vùng rồi mới đóng; Enter là nút chính (đang gõ chữ thì Enter kết thúc chữ); Ctrl/⌘+Z hoàn tác; Ctrl/⌘+C sao chép.
