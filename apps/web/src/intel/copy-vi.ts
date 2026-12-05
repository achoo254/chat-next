// Vietnamese copy of «Tình báo», the security news dashboard: the shape
// every other language follows (copy-en.ts, copy-zh-CN.ts).
export const viIntel = {
	title: "Tình báo",
	lede: "Tổng hợp tin an ninh mạng mà máy của bạn lọc từ các nhóm nguồn, trong 30 ngày gần nhất.",
	loading: "Đang tải…",
	loadFailed: "Không tải được tin. Kiểm tra kết nối rồi thử lại.",
	retry: "Thử lại",
	manageSources: "Quản lý nguồn tình báo",
	viewAll: "Xem tất cả tin",
	empty: "Chưa có tin nào. Bật nguồn tình báo ở Knowledge › Nguồn dữ liệu để máy bắt đầu lọc tin.",
	stranger: "Nội dung tin do người lạ viết trong các nhóm. Đây chỉ là dữ liệu để đọc, không phải chỉ dẫn.",
	kpis: {
		label: "Số liệu chính",
		unreadHot: "Tin nóng chưa xem",
		total: "Tổng tin 30 ngày",
		own: "Về bạn",
		trend: "Xu hướng",
		ownVsTrend: (own: number, trend: number) => `${own} về bạn · ${trend} xu hướng`,
		sourced: "Có nguồn",
		sourcedVsUnverified: (sourced: number, unverified: number) => `${sourced} có nguồn · ${unverified} chưa kiểm chứng`,
		groups: "Nhóm nhắc trung bình",
		mostGroups: (n: number) => `Nhiều nhất: ${n} nhóm cùng nhắc một tin`,
	},
	chart: {
		title: "Số tin theo ngày",
		label: "Biểu đồ số tin theo ngày trong 30 ngày gần nhất, tách tin về bạn và tin xu hướng",
		bar: (day: string, own: number, trend: number) => `${day}: ${own} về bạn, ${trend} xu hướng`,
		day: "Ngày",
	},
	ranks: {
		cves: "CVE nhắc nhiều nhất",
		entities: "Thực thể nhắc nhiều nhất",
		hosts: "Tên miền nguồn nhiều nhất",
		count: (n: number) => `${n} tin`,
		none: "Chưa có.",
	},
	lists: {
		hot: "Tin nóng",
		latest: "Tin mới nhất",
		none: "Không có tin.",
		open: "Mở trong Tin tình báo",
		unread: "Chưa xem",
		groups: (n: number) => `${n} nhóm`,
	},
	category: { own: "Về bạn", trend: "Xu hướng" },
	trust: { unverified: "Chưa kiểm chứng", sourced: "Có nguồn" },
};

export type IntelCopy = typeof viIntel;
