package replyassist

import "app.local/server/internal/locale"

// reminderCopy is the text of the reminders in one language: the owner's
// app language (chat.UserLocale), as the assistant speaks.
type reminderCopy struct {
	// overdueItem: name, item text, due date.
	overdueItem string
	// overdueWithheld: due date, of an item AI may not read.
	overdueWithheld string
	// overdueHead: count of items, when there are several.
	overdueHead string
	// overdueMore: count of items not listed.
	overdueMore string
	dateLayout  string
	// dailyNear: runs, cap, percent; dailyFull: cap.
	dailyNear, dailyFull string
	// opusNear: strong-model runs, cap, percent; opusFull: cap.
	opusNear, opusFull string
}

var reminderCopies = map[string]reminderCopy{
	locale.VI: {
		overdueItem:     "Việc với %s: %s, hạn %s",
		overdueWithheld: "Bạn có một việc đã quá hạn, hạn %s",
		overdueHead:     "%d việc đã quá hạn:",
		overdueMore:     "…và %d việc khác",
		dateLayout:      "15:04 02/01/2006",
		dailyNear:       "Trợ lý trả lời đã dùng %d/%d lượt phân tích hôm nay (%d%%).",
		dailyFull:       "Trợ lý trả lời đã dùng hết %d lượt phân tích hôm nay. Ngày mai dùng tiếp, hoặc tăng trần trong Cài đặt.",
		opusNear:        "Trợ lý trả lời đã dùng %d/%d lượt phân tích kỹ (Opus) hôm nay (%d%%).",
		opusFull:        "Trợ lý trả lời đã dùng hết %d lượt phân tích kỹ (Opus) hôm nay. Các lần sau trong ngày dùng Sonnet.",
	},
	locale.EN: {
		overdueItem:     "With %s: %s, due %s",
		overdueWithheld: "You have an overdue item, due %s",
		overdueHead:     "%d items are overdue:",
		overdueMore:     "…and %d more",
		dateLayout:      "Jan 2, 2006 15:04",
		dailyNear:       "The reply assistant used %d of %d analyses today (%d%%).",
		dailyFull:       "The reply assistant used all %d analyses of today. It goes on tomorrow, or raise the cap in Settings.",
		opusNear:        "The reply assistant used %d of %d deep analyses (Opus) today (%d%%).",
		opusFull:        "The reply assistant used all %d deep analyses (Opus) of today. Later runs today use Sonnet.",
	},
	locale.ZhCN: {
		overdueItem:     "与%s的事项：%s，截止 %s",
		overdueWithheld: "你有一项事项已逾期，截止 %s",
		overdueHead:     "%d 项事项已逾期：",
		overdueMore:     "……还有 %d 项",
		dateLayout:      "2006-01-02 15:04",
		dailyNear:       "回复助手今天已用 %d/%d 次分析（%d%%）。",
		dailyFull:       "回复助手今天的 %d 次分析已用完。明天继续，或在设置中提高上限。",
		opusNear:        "回复助手今天已用 %d/%d 次深度分析（Opus）（%d%%）。",
		opusFull:        "回复助手今天的 %d 次深度分析（Opus）已用完。今天之后的分析使用 Sonnet。",
	},
}

// reminderCopyOf is the copy of lang, Vietnamese for any other.
func reminderCopyOf(lang string) reminderCopy {
	if c, ok := reminderCopies[lang]; ok {
		return c
	}
	return reminderCopies[locale.Default]
}
