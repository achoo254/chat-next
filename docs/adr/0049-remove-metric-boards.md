# ADR 0049: Gỡ bảng số liệu («Kinh doanh»)

Trạng thái: **đã chấp nhận** (15/12/2026, quyết định của chủ sở hữu). Thay [ADR 0036](./0036-metric-boards.md) và phần «Kinh doanh chỉ còn
nguồn nhóm chat» của [ADR 0044](./0044-intel-bot-and-lean-knowledge.md). Plan: `plans/dattqh/261215-0838-go-module-kinh-doanh/` của workspace.

## Bối cảnh

Bảng số liệu đọc con số trong tin báo cáo của bot ở nhóm chat, vẽ biểu đồ, báo cảnh báo và nhờ máy tunelo viết phân tích theo tuần, tháng.
Ngày 07/12/2026 module đã bị cắt còn nguồn nhóm chat. Ngày 15/12/2026 chủ sở hữu thấy module vẫn không giúp gì nhiều cho công việc của mình
và chọn gỡ hẳn thay vì chỉ tắt cờ. Không app nào khác đọc bảng số liệu (việc cho Hành Trình đọc số liệu đã hoãn từ 05/12).

## Quyết định

- **Web:** bỏ màn `/metrics`, mục «Kinh doanh» trên thanh bên và thanh trên, chip «đã đọc n số» dưới tin, khối «Nguồn dữ liệu» trong thông
  tin nhóm, mục «Dạy mẫu từ tin này» trong menu tin. Service worker không đọc push `metric_alert` nữa và không mở đường dẫn `/metrics/...`.
- **Server:** bỏ package `internal/metrics` (bộ đọc, cảnh báo, phân tích), `MetricsService`, tool MCP `metrics_*`, hai lời gọi máy
  `ListMetricsAnalysisJobs` và `PostMetricsAnalysis`, push cảnh báo bảng, thông báo phân tích trong chat Trợ lý, cấu hình `METRICS_ENABLED`
  và `METRICS_OWNER_IDS` (biến còn trong env thì bị bỏ qua), `metrics.json` trong bản xuất dữ liệu. URL webhook cũ `/hook/m/...` vẫn trả
  `410 Gone`.
- **Agent tunelo:** bỏ lịch phân tích bảng và các tool `metrics_*` khỏi nhóm `chat`. Máy chạy tunelo cũ vẫn hỏi `ListMetricsAnalysisJobs`
  mỗi 10 phút; lỗi được bắt và chỉ ghi log cho tới khi máy lên bản mới.
- **Proto:** xoá `metrics.proto`, các RPC và message phân tích trong `machines.proto`, trường `Message.metric_read` (số 28 và tên giữ ở
  `reserved`) cùng message và enum của nó. `buf.yaml` ghi các ngoại lệ breaking này.
- **Dữ liệu:** migration `0119` xoá schema `metrics` và con trỏ outbox `metrics`. Trước khi deploy, schema được dump riêng trên server
  (`metrics-retired-*.dump`) cùng bản sao lưu DB thường lệ; không chép vào repo. Các bài phân tích đã lưu trong Knowledge giữ nguyên: đó là
  ghi chú của chủ.
- Gói đọc số trong `packages/core` và đặc tả `spec/metric-numbers` bỏ theo, vì chỉ bảng số liệu dùng.

## Hệ quả

- Binary trước `0119` không chạy được module bảng số liệu trên schema mới; quay code về bản trước thì phải chạy migration xuống trước.
- Migration xuống chạy lại phần Up của `0105` tới `0112` rồi `0115`, cho lại schema rỗng; dữ liệu chỉ lấy lại được từ bản dump (thao tác tay
  trên prod, phải hỏi chủ sở hữu).
- Location nginx `PostMetricsAnalysis` bỏ khỏi conf trong repo; trên server nó mất ở lần cài conf nginx kế tiếp, để lại thì vô hại.

## Thay đổi an toàn

Muốn có lại bảng số liệu thì viết ADR mới: thiết kế lại từ nhu cầu thật, không khôi phục nguyên trạng.
