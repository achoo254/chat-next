package intelbot

import (
	"fmt"

	"app.local/server/internal/botadmin"
	"app.local/server/internal/brand"
	"app.local/server/internal/kb"
	"app.local/server/internal/locale"
)

// The bot speaks to each owner in the language their app shows
// (chat.UserLocale): Vietnamese, English or Simplified Chinese. Its account
// (name, description, command menu) is one for everyone and stays
// Vietnamese, as the assistant's; the commands keep their Vietnamese names
// in every language. Product names come from the brand.

// Username is the bot's fixed username in every tenant.
const Username = "tinh_bao_bot"

// Commands of the bot's menu.
const (
	cmdStart    = "start"
	cmdToday    = "hom_nay"
	cmdWeek     = "tuan"
	cmdSearch   = "tim"
	cmdSources  = "nguon"
	cmdSettings = "cai_dat"
)

// copyText is everything the bot says to an owner in one language. Fields
// ending in F are fmt formats.
type copyText struct {
	welcome, help, notOwner, closed string

	// Security news.
	hotHead, intelDayHeadF, intelWeekHeadF string
	groupsF, trustSourced, trustUnverified string
	cvesF, hostsF, unreadable              string

	// Architecture news.
	archDayHeadF, archWeekHeadF, archScoreF string
	archKinds                               map[string]string
	weekLinkF                               string
	nothingDay, nothingWeek                 string

	// Buttons.
	btnRead, btnReadAll, btnOriginal, btnMute, btnDrop   string
	btnMore, btnOpenWeek, btnAddSource, btnPrev, btnNext string
	btnHourDown, btnHourUp, btnTopDown, btnTopUp         string
	btnIntelDigestF, btnArchDigestF                      string

	// What a pressed button leaves in the message.
	doneRead, doneReadAll, doneMuted string

	// Answers to button presses.
	answerNotFound, answerSourceNotFound, answerExpired string

	// Search.
	searchUsage, searchHeadF, searchNoneF string

	// Sources.
	intelSourcesHeadF, intelSourcesHint, intelSourcesNone string
	archSourcesHeadF, archSourcesNone, pageF              string
	stateTrial, stateActive                               string
	addSourceAsk, addSourceDoneF, addSourceBad            string
	sourceAddedF, reasonF                                 string
	readersHead, readerIntelF, readerArchF, readerNone    string
	readersHint, readersNoMachine                         string

	// Settings.
	settingsF, on, off string

	// «Nhờ AI đối chiếu».
	btnAI, answerTriageRunning                string
	triagePendingF, triageHeadF, triageFooter string
	triageFailed, triageNoReader              string
	triageOfflineF, triageOldF                string
}

// newCopies builds the bot's text in every language from the brand.
func newCopies(b brand.Names) map[string]copyText {
	return map[string]copyText{
		locale.VI: {
			welcome: fmt.Sprintf("Chào bạn! Mình là bot Tình báo của %s: mình gửi tin an ninh nóng ngay khi có, "+
				"tóm tắt tin an ninh và tin kiến trúc mỗi sáng, và giúp bạn tìm lại tin cũ.", b.AppName),
			help: "Các lệnh:\n" +
				"/hom_nay: tóm tắt 24 giờ qua\n" +
				"/tuan: tin nổi bật 7 ngày qua\n" +
				"/tim <từ khoá>: tìm tin cũ, không cần gõ dấu\n" +
				"/nguon: xem và tắt nguồn tin\n" +
				"/cai_dat: giờ gửi tóm tắt và số tin",
			notOwner:        "Bot này chỉ dành cho chủ dữ liệu tình báo.",
			closed:          "Knowledge đang tạm đóng, bạn thử lại sau nhé.",
			hotHead:         "🛡 An ninh · nóng",
			intelDayHeadF:   "🛡 An ninh · 24 giờ qua · %d tin",
			intelWeekHeadF:  "🛡 An ninh · 7 ngày qua · %d tin",
			groupsF:         "%d nhóm nhắc tới",
			trustSourced:    "có nguồn",
			trustUnverified: "chưa kiểm chứng",
			cvesF:           "CVE: %s",
			hostsF:          "Tên miền: %s",
			unreadable:      "(không đọc được nội dung tin)",
			archDayHeadF:    "🏗 Kiến trúc hôm nay · %d tin",
			archWeekHeadF:   "🏗 Kiến trúc 7 ngày qua · %d tin",
			archScoreF:      "điểm %d",
			archKinds: map[string]string{kb.ArchItemPattern: "mẫu", kb.ArchItemRelease: "phát hành",
				kb.ArchItemCaseStudy: "tình huống", kb.ArchItemDiscussion: "thảo luận"},
			weekLinkF:            "📚 Bài tóm tắt kiến trúc tuần %s: %s",
			nothingDay:           "Không có tin mới trong 24 giờ qua.",
			nothingWeek:          "Không có tin nào trong 7 ngày qua.",
			btnRead:              "✓ Đọc",
			btnReadAll:           "✓ Đọc tất cả",
			btnOriginal:          "↗ Gốc",
			btnMute:              "🔇 Tắt nguồn",
			btnDrop:              "🔇 Gỡ nguồn",
			btnMore:              "Xem thêm",
			btnOpenWeek:          "📚 Mở bài tóm tắt tuần",
			btnAddSource:         "➕ Thêm nguồn",
			btnPrev:              "‹ Trước",
			btnNext:              "Sau ›",
			btnHourDown:          "Giờ −",
			btnHourUp:            "Giờ +",
			btnTopDown:           "Số tin −",
			btnTopUp:             "Số tin +",
			btnIntelDigestF:      "An ninh: %s",
			btnArchDigestF:       "Kiến trúc: %s",
			doneRead:             "✓ Đã đọc",
			doneReadAll:          "✓ Đã đánh dấu đã đọc tất cả",
			doneMuted:            "🔇 Đã tắt nguồn",
			answerNotFound:       "Không tìm thấy tin",
			answerSourceNotFound: "Không tìm thấy nguồn",
			answerExpired:        "Nút này đã hết hạn, bạn gõ lại lệnh nhé",
			searchUsage:          "Cách dùng: /tim <từ khoá>, ví dụ /tim openssl. Không cần gõ dấu.",
			searchHeadF:          "🔎 «%s» · %d–%d trên %d tin",
			searchNoneF:          "Không tìm thấy tin nào cho «%s».",
			readersHead:          "🖥 Máy đọc tin",
			readerIntelF:         "Tin an ninh: %s",
			readerArchF:          "Tin kiến trúc: %s",
			readerNone:           "chưa chọn",
			readersHint:          "Bấm 📡 để chọn máy đọc tin an ninh, 🏗 cho tin kiến trúc. Máy cần chạy tunelo và có khoá Cố vấn.",
			readersNoMachine:     "Tài khoản chưa có máy nào. Cài tunelo trên một máy để nó đọc tin.",
			intelSourcesHeadF:    "📡 Nguồn tình báo · %d nhóm",
			intelSourcesHint:     "Bật thêm nhóm ở bảng thông tin của nhóm.",
			intelSourcesNone:     "Chưa có nhóm nào làm nguồn tình báo. Bật một nhóm ở bảng thông tin của nhóm.",
			archSourcesHeadF:     "🏗 Nguồn kiến trúc · %d nguồn",
			archSourcesNone:      "Chưa có nguồn kiến trúc nào đang đọc.",
			pageF:                "Trang %d/%d",
			stateTrial:           "đang thử",
			stateActive:          "đang đọc",
			addSourceAsk: "Gửi nguồn kiến trúc muốn thêm trong tin kế tiếp, một trong các dạng:\n" +
				"• @kenh (kênh Telegram)\n• https://… (RSS)\n• hn_query <từ khoá>\n• github_repo chu/repo\n" +
				"• bluesky_actor ten.bsky.social\n• reddit_sub ten\n" +
				"Thêm tiêu đề sau dấu |, ví dụ: @kenh | Kênh kiến trúc",
			addSourceDoneF: "🏗 Đã thêm nguồn «%s», đang thử.",
			addSourceBad:   "Không đọc được nguồn này.",
			sourceAddedF:   "🏗 Cố vấn đã thêm nguồn «%s».",
			reasonF:        "Lý do: %s",
			settingsF: "⚙ Cài đặt bot Tình báo\n" +
				"• Giờ gửi tóm tắt: %02d:00\n• Số tin kiến trúc mỗi ngày: %d\n• Tóm tắt an ninh: %s\n• Tóm tắt kiến trúc: %s",
			btnAI:               "🤖 Đối chiếu",
			answerTriageRunning: "Đang đối chiếu",
			triagePendingF:      "🤖 Đang đối chiếu… Máy %s sẽ nhận việc trong khoảng một phút.",
			triageHeadF:         "🤖 Đối chiếu · %s",
			triageFooter:        "AI chỉ đề xuất, bạn tự quyết.",
			triageFailed:        "Máy không trả lời kịp, bấm lại để thử.",
			triageNoReader:      "Chưa chọn máy kéo tin nên chưa nhờ AI đối chiếu được. Chọn máy kéo tin ở mục Máy trong app, rồi bấm lại.",
			triageOfflineF:      "Máy %s đang không trực tuyến. Bật máy và tunelo, rồi bấm lại.",
			triageOldF:          "Máy %s cần bản tunelo mới hơn để đối chiếu. Chạy tunelo update trên máy đó, rồi bấm lại.",
			on:                  "bật",
			off:                 "tắt",
		},
		locale.EN: {
			welcome: fmt.Sprintf("Hi! I'm the %s intelligence bot: I send hot security news as soon as it comes, "+
				"a digest of security and architecture news every morning, and help you find older news.", b.AppName),
			help: "Commands:\n" +
				"/hom_nay: digest of the last 24 hours\n" +
				"/tuan: top news of the last 7 days\n" +
				"/tim <words>: search older news, accents optional\n" +
				"/nguon: see and turn off news sources\n" +
				"/cai_dat: digest time and number of items",
			notOwner:        "This bot is only for the owner of intelligence data.",
			closed:          "Knowledge is closed for now, please try again later.",
			hotHead:         "🛡 Security · hot",
			intelDayHeadF:   "🛡 Security · last 24 hours · %d items",
			intelWeekHeadF:  "🛡 Security · last 7 days · %d items",
			groupsF:         "mentioned by %d groups",
			trustSourced:    "sourced",
			trustUnverified: "unverified",
			cvesF:           "CVE: %s",
			hostsF:          "Domains: %s",
			unreadable:      "(the text of this item cannot be read)",
			archDayHeadF:    "🏗 Architecture today · %d items",
			archWeekHeadF:   "🏗 Architecture, last 7 days · %d items",
			archScoreF:      "score %d",
			archKinds: map[string]string{kb.ArchItemPattern: "pattern", kb.ArchItemRelease: "release",
				kb.ArchItemCaseStudy: "case study", kb.ArchItemDiscussion: "discussion"},
			weekLinkF:            "📚 Weekly architecture digest %s: %s",
			nothingDay:           "No new news in the last 24 hours.",
			nothingWeek:          "No news in the last 7 days.",
			btnRead:              "✓ Read",
			btnReadAll:           "✓ Read all",
			btnOriginal:          "↗ Original",
			btnMute:              "🔇 Mute source",
			btnDrop:              "🔇 Remove source",
			btnMore:              "More",
			btnOpenWeek:          "📚 Open the weekly digest",
			btnAddSource:         "➕ Add source",
			btnPrev:              "‹ Previous",
			btnNext:              "Next ›",
			btnHourDown:          "Hour −",
			btnHourUp:            "Hour +",
			btnTopDown:           "Items −",
			btnTopUp:             "Items +",
			btnIntelDigestF:      "Security: %s",
			btnArchDigestF:       "Architecture: %s",
			doneRead:             "✓ Read",
			doneReadAll:          "✓ All marked as read",
			doneMuted:            "🔇 Source turned off",
			answerNotFound:       "News not found",
			answerSourceNotFound: "Source not found",
			answerExpired:        "This button has expired, please send the command again",
			searchUsage:          "Usage: /tim <words>, for example /tim openssl. Accents are optional.",
			searchHeadF:          "🔎 “%s” · %d–%d of %d",
			searchNoneF:          "Nothing found for “%s”.",
			readersHead:          "🖥 News readers",
			readerIntelF:         "Security news: %s",
			readerArchF:          "Architecture news: %s",
			readerNone:           "none chosen",
			readersHint:          "Press 📡 to choose the machine reading security news, 🏗 for architecture news. It must run tunelo and hold an Advisor key.",
			readersNoMachine:     "The account has no machine yet. Install tunelo on one to read news.",
			intelSourcesHeadF:    "📡 Intelligence sources · %d groups",
			intelSourcesHint:     "Turn on more groups in a group's info panel.",
			intelSourcesNone:     "No group is an intelligence source yet. Turn one on in a group's info panel.",
			archSourcesHeadF:     "🏗 Architecture sources · %d",
			archSourcesNone:      "No architecture source is being read.",
			pageF:                "Page %d/%d",
			stateTrial:           "on trial",
			stateActive:          "active",
			addSourceAsk: "Send the architecture source to add in your next message, as one of:\n" +
				"• @channel (Telegram channel)\n• https://… (RSS)\n• hn_query <words>\n• github_repo owner/repo\n" +
				"• bluesky_actor name.bsky.social\n• reddit_sub name\n" +
				"Add a title after |, for example: @channel | Architecture channel",
			addSourceDoneF: "🏗 Source “%s” added, on trial.",
			addSourceBad:   "This source could not be read.",
			sourceAddedF:   "🏗 The Advisor added the source “%s”.",
			reasonF:        "Reason: %s",
			settingsF: "⚙ Intelligence bot settings\n" +
				"• Digest time: %02d:00 (Vietnam time)\n• Architecture items per day: %d\n• Security digest: %s\n• Architecture digest: %s",
			btnAI:               "🤖 AI check",
			answerTriageRunning: "Already checking",
			triagePendingF:      "🤖 Checking… The machine %s will take it within about a minute.",
			triageHeadF:         "🤖 Check · %s",
			triageFooter:        "The AI only suggests; you decide.",
			triageFailed:        "The machine did not answer in time; press again to retry.",
			triageNoReader:      "No machine reads your news yet, so the AI cannot check it. Choose a reader machine under Machines in the app, then press again.",
			triageOfflineF:      "The machine %s is offline. Turn it and tunelo on, then press again.",
			triageOldF:          "The machine %s needs a newer tunelo to check news. Run tunelo update on it, then press again.",
			on:                  "on",
			off:                 "off",
		},
		locale.ZhCN: {
			welcome: fmt.Sprintf("你好！我是 %s 的情报机器人：有紧急安全消息时立即发送，"+
				"每天早上发送安全和架构消息摘要，并帮你查找以前的消息。", b.AppName),
			help: "命令：\n" +
				"/hom_nay：过去 24 小时的摘要\n" +
				"/tuan：过去 7 天的重点消息\n" +
				"/tim <关键词>：搜索以前的消息，无需输入声调\n" +
				"/nguon：查看并关闭消息来源\n" +
				"/cai_dat：摘要时间和条数",
			notOwner:        "此机器人仅供情报数据的所有者使用。",
			closed:          "Knowledge 暂时关闭，请稍后再试。",
			hotHead:         "🛡 安全 · 紧急",
			intelDayHeadF:   "🛡 安全 · 过去 24 小时 · %d 条",
			intelWeekHeadF:  "🛡 安全 · 过去 7 天 · %d 条",
			groupsF:         "%d 个群组提到",
			trustSourced:    "有来源",
			trustUnverified: "未核实",
			cvesF:           "CVE：%s",
			hostsF:          "域名：%s",
			unreadable:      "（无法读取此消息的内容）",
			archDayHeadF:    "🏗 今日架构 · %d 条",
			archWeekHeadF:   "🏗 过去 7 天的架构 · %d 条",
			archScoreF:      "评分 %d",
			archKinds: map[string]string{kb.ArchItemPattern: "模式", kb.ArchItemRelease: "发布",
				kb.ArchItemCaseStudy: "案例", kb.ArchItemDiscussion: "讨论"},
			weekLinkF:            "📚 每周架构摘要 %s：%s",
			nothingDay:           "过去 24 小时没有新消息。",
			nothingWeek:          "过去 7 天没有消息。",
			btnRead:              "✓ 已读",
			btnReadAll:           "✓ 全部已读",
			btnOriginal:          "↗ 原文",
			btnMute:              "🔇 关闭来源",
			btnDrop:              "🔇 移除来源",
			btnMore:              "更多",
			btnOpenWeek:          "📚 打开每周摘要",
			btnAddSource:         "➕ 添加来源",
			btnPrev:              "‹ 上一页",
			btnNext:              "下一页 ›",
			btnHourDown:          "时间 −",
			btnHourUp:            "时间 +",
			btnTopDown:           "条数 −",
			btnTopUp:             "条数 +",
			btnIntelDigestF:      "安全：%s",
			btnArchDigestF:       "架构：%s",
			doneRead:             "✓ 已读",
			doneReadAll:          "✓ 已全部标为已读",
			doneMuted:            "🔇 已关闭来源",
			answerNotFound:       "找不到该消息",
			answerSourceNotFound: "找不到该来源",
			answerExpired:        "此按钮已过期，请重新发送命令",
			searchUsage:          "用法：/tim <关键词>，例如 /tim openssl。无需输入声调。",
			searchHeadF:          "🔎 “%s” · 第 %d–%d 条，共 %d 条",
			searchNoneF:          "没有找到与“%s”相关的消息。",
			readersHead:          "🖥 读取消息的设备",
			readerIntelF:         "安全消息：%s",
			readerArchF:          "架构消息：%s",
			readerNone:           "未选择",
			readersHint:          "按 📡 选择读取安全消息的设备，🏗 选择读取架构消息的设备。设备需运行 tunelo 并持有顾问密钥。",
			readersNoMachine:     "账号还没有设备。在一台设备上安装 tunelo 即可读取消息。",
			intelSourcesHeadF:    "📡 情报来源 · %d 个群组",
			intelSourcesHint:     "在群组的信息面板中开启更多群组。",
			intelSourcesNone:     "还没有群组作为情报来源。请在群组的信息面板中开启。",
			archSourcesHeadF:     "🏗 架构来源 · %d 个",
			archSourcesNone:      "没有正在读取的架构来源。",
			pageF:                "第 %d/%d 页",
			stateTrial:           "试用中",
			stateActive:          "读取中",
			addSourceAsk: "请在下一条消息中发送要添加的架构来源，格式之一：\n" +
				"• @频道（Telegram 频道）\n• https://…（RSS）\n• hn_query <关键词>\n• github_repo 用户/仓库\n" +
				"• bluesky_actor 名称.bsky.social\n• reddit_sub 名称\n" +
				"可在 | 后添加标题，例如：@频道 | 架构频道",
			addSourceDoneF: "🏗 已添加来源“%s”，试用中。",
			addSourceBad:   "无法识别此来源。",
			sourceAddedF:   "🏗 顾问添加了来源“%s”。",
			reasonF:        "原因：%s",
			settingsF: "⚙ 情报机器人设置\n" +
				"• 摘要时间：%02d:00（越南时间）\n• 每天架构条数：%d\n• 安全摘要：%s\n• 架构摘要：%s",
			btnAI:               "🤖 AI 核对",
			answerTriageRunning: "正在核对",
			triagePendingF:      "🤖 正在核对… 设备 %s 将在约一分钟内接手。",
			triageHeadF:         "🤖 核对 · %s",
			triageFooter:        "AI 仅提供建议，由你决定。",
			triageFailed:        "设备未及时回复，请再按一次重试。",
			triageNoReader:      "还没有设备读取你的消息，AI 无法核对。请在应用的“设备”中选择读取设备，然后再按一次。",
			triageOfflineF:      "设备 %s 当前离线。请打开设备和 tunelo，然后再按一次。",
			triageOldF:          "设备 %s 需要更新版本的 tunelo 才能核对。请在该设备上运行 tunelo update，然后再按一次。",
			on:                  "开",
			off:                 "关",
		},
	}
}

// systemBot is the bot's account, one for every owner (Vietnamese).
func systemBot(b brand.Names) botadmin.SystemBot {
	return botadmin.SystemBot{
		Role:     botadmin.RoleIntel,
		Username: Username,
		Name:     "Tình báo",
		Description: fmt.Sprintf("Bot Tình báo của %s: tin an ninh nóng, tóm tắt tin an ninh và tin kiến trúc mỗi ngày, "+
			"tìm tin cũ và quản lý nguồn tin. Intelligence news of %s. %s 的情报消息。", b.AppName, b.AppName, b.AppName),
		About:    "Tin an ninh và kiến trúc của bạn · Your security and architecture news · 你的安全与架构消息",
		Commands: commands(),
	}
}

// commands is the bot's command menu, in private chats.
func commands() []botadmin.CommandSet {
	return []botadmin.CommandSet{{Scope: botadmin.ScopePrivate, Commands: []botadmin.Command{
		{Command: cmdStart, Description: "Bắt đầu và xem giới thiệu"},
		{Command: cmdToday, Description: "Tóm tắt 24 giờ qua"},
		{Command: cmdWeek, Description: "Tin nổi bật 7 ngày qua"},
		{Command: cmdSearch, Description: "Tìm tin cũ theo từ khoá"},
		{Command: cmdSources, Description: "Xem và tắt nguồn tin"},
		{Command: cmdSettings, Description: "Giờ gửi tóm tắt và số tin"},
	}}}
}
