package push

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/chat"
	"app.local/server/internal/webpush"
)

// Push message settings.
const (
	// messageTTL is how long a push service keeps a message for a device
	// that is offline.
	messageTTL = 24 * time.Hour
	// PadTo pads payloads (webpush.SenderOptions.PadTo), so their size
	// reveals less about the message.
	PadTo = 128
	// machineTTL is how long a push service keeps a machine's "needs you"
	// push: a request older than that has likely been answered or expired.
	machineTTL = time.Hour
	// accountDeviceTTL is how long a push service keeps a "new device"
	// push: the owner should learn of it even a day later.
	accountDeviceTTL = 24 * time.Hour
	// usageHintTTL is how long a push service keeps a usage hint push: the
	// hint is for a session still running, which the agent counts as one
	// with a call in the last 30 minutes.
	usageHintTTL = 30 * time.Minute
	// advisorAnswerTTL is how long a push service keeps an "Advisor
	// answered" push: the answer waits in the machine's journal, but the
	// question was asked minutes ago.
	advisorAnswerTTL = time.Hour
	// machineKeyChangedTTL is how long a push service keeps a "machine key
	// changed" push: the owner should hear of it even a day later.
	machineKeyChangedTTL = 24 * time.Hour
	// machineSSHTTL is how long a push service keeps a "machine opened SSH"
	// push: like a new device on the account, the owner should hear of it
	// even a day later.
	machineSSHTTL = 24 * time.Hour
	// sessionMessageTTL: a message of another machine's session waits for
	// the owner this long on the machine, then it is dropped.
	sessionMessageTTL = 24 * time.Hour
	// inboxTTL is how long a push service keeps a "needs an answer" push:
	// the chat still waits for the user a few hours later.
	inboxTTL = 6 * time.Hour
)

// copyText is the server-written text of notifications, per locale.
type copyText struct {
	hidden, photo, video, audio, voice, file string
	// Machine pushes (fmt formats): the AI's name and the machine's name,
	// and for machinePending also the number of waiting requests.
	machineApproval, machineQuestion, machinePending string
	// anyAI names the AI when the notice names none the server knows.
	anyAI string
	// usageHint names the machine only (fmt format).
	usageHint string
	// advisorAnswer names the machine only (fmt format).
	advisorAnswer string
	// machineKeyChanged: a machine refused to link to another machine of
	// the account whose key changed (fmt format: the refusing machine, the
	// other one).
	machineKeyChanged string
	// machineSSH: another machine opened SSH into a machine (fmt format: the
	// machine, the other one); machineSSHMany with the count since the last
	// push as the third argument.
	machineSSH, machineSSHMany string
	// sessionMessage: a session of another machine sent a message waiting
	// for the owner on a machine (fmt format: the machine, the other one);
	// sessionMessageMany with how many wait.
	sessionMessage, sessionMessageMany string
	// accountDevice: a device key was added to the account (fmt format: the
	// device's name and platform).
	accountDevice string
	// inboxNow: a chat needs an answer (fmt format: the chat's name);
	// inboxNowUnnamed when the chat has no name.
	inboxNow, inboxNowUnnamed string
	// metricAlert: a metric board has a new alert, by kind; never a
	// number or a name.
	metricAlert map[string]string
	// newsBot is the body of every message of the «Tình báo» bot: its
	// messages carry what strangers wrote, which a lock screen never shows.
	newsBot string
}

var copies = map[string]copyText{
	LocaleVI: {hidden: "Bạn có tin nhắn mới", photo: "Ảnh", video: "Video", audio: "Âm thanh", voice: "Tin nhắn thoại", file: "Tệp",
		machineApproval: "%s trên %s cần bạn duyệt", machineQuestion: "%s trên %s cần bạn trả lời",
		machinePending: "%s trên %s có %d việc cần bạn", anyAI: "AI",
		usageHint:          "Có gợi ý dùng AI tiết kiệm hơn cho một phiên trên %s",
		advisorAnswer:      "Cố vấn đã trả lời trên %s",
		machineKeyChanged:  "%s không kết nối tới %s vì khoá máy đã đổi. Nếu bạn vừa cài lại máy đó, chạy tunelo machines trust",
		machineSSH:         "%[2]s vừa mở SSH vào %[1]s. Không phải bạn? Tắt bằng tunelo config machine-ssh off trên %[1]s",
		machineSSHMany:     "%[2]s đã mở %[3]d kết nối SSH vào %[1]s trong 10 phút qua",
		sessionMessage:     "Có tin từ phiên AI trên %[2]s chờ bạn duyệt trên %[1]s",
		sessionMessageMany: "%[3]d tin từ phiên AI của máy khác chờ bạn duyệt trên %[1]s",
		accountDevice:      "Thiết bị mới được thêm vào tài khoản: %s (%s). Không phải bạn? Thu hồi ngay trong AI Agent",
		inboxNow:           "Cần trả lời: %s", inboxNowUnnamed: "Có một chat cần bạn trả lời",
		metricAlert: map[string]string{"silence": "Bảng số liệu: một nguồn đã im lặng lâu hơn thường lệ",
			"swing": "Bảng số liệu: một chỉ số biến động mạnh", "template_error": "Bảng số liệu: một nguồn không còn khớp mẫu đọc"}, newsBot: "Có tin tình báo mới"},
	LocaleEN: {hidden: "You have a new message", photo: "Photo", video: "Video", audio: "Audio", voice: "Voice message", file: "File",
		machineApproval: "%s on %s needs your approval", machineQuestion: "%s on %s needs your answer",
		machinePending: "%s on %s has %d requests waiting for you", anyAI: "AI",
		usageHint:          "A tip to use the AI more efficiently in a session on %s",
		advisorAnswer:      "Advisor answered on %s",
		machineKeyChanged:  "%s did not connect to %s: its machine key changed. If you just reinstalled it, run tunelo machines trust",
		machineSSH:         "%[2]s opened SSH into %[1]s. Not you? Turn it off with tunelo config machine-ssh off on %[1]s",
		machineSSHMany:     "%[2]s opened %[3]d SSH connections into %[1]s in the last 10 minutes",
		sessionMessage:     "A message from an AI session on %[2]s waits for you on %[1]s",
		sessionMessageMany: "%[3]d messages from other machines' AI sessions wait for you on %[1]s",
		accountDevice:      "A new device was added to your account: %s (%s). Not you? Revoke it in AI Agent",
		inboxNow:           "Needs an answer: %s", inboxNowUnnamed: "A chat needs your answer",
		metricAlert: map[string]string{"silence": "Metric boards: a source has been quiet for longer than usual",
			"swing": "Metric boards: a metric moved sharply", "template_error": "Metric boards: a source no longer matches its template"}, newsBot: "There is new intelligence news"},
	LocaleZhCN: {hidden: "你有一条新消息", photo: "照片", video: "视频", audio: "音频", voice: "语音消息", file: "文件",
		machineApproval: "%[2]s 上的 %[1]s 需要你批准", machineQuestion: "%[2]s 上的 %[1]s 需要你回答",
		machinePending: "%[2]s 上的 %[1]s 有 %[3]d 个请求等你处理", anyAI: "AI",
		usageHint:          "%s 上的一个会话有更省用量的建议",
		advisorAnswer:      "%s 上的顾问已回答",
		machineKeyChanged:  "%s 未连接到 %s：机器密钥已更改。如果你刚重装了该机器，请运行 tunelo machines trust",
		machineSSH:         "%[2]s 刚通过 SSH 连接到 %[1]s。不是你？请在 %[1]s 上运行 tunelo config machine-ssh off 关闭",
		machineSSHMany:     "%[2]s 在过去 10 分钟内通过 SSH 连接到 %[1]s %[3]d 次",
		sessionMessage:     "%[2]s 上的 AI 会话发来一条消息，正在 %[1]s 上等待你批准",
		sessionMessageMany: "%[1]s 上有 %[3]d 条来自其他机器 AI 会话的消息等待你批准",
		accountDevice:      "你的账号添加了新设备：%s（%s）。不是你？请在 AI Agent 中撤销",
		inboxNow:           "需要回复：%s", inboxNowUnnamed: "有一个聊天需要你回复",
		metricAlert: map[string]string{"silence": "指标看板：有一个来源比平时安静得更久",
			"swing": "指标看板：有一个指标大幅波动", "template_error": "指标看板：有一个来源不再匹配读取模板"}, newsBot: "有新的情报消息"},
}

// Payload is the JSON the service worker receives (apps/web/src/sw). A
// message push has ChatID and no Kind; a machine push (ADR 0013) has Kind
// KindMachine, MachineID and SessionID instead of ChatID; a new device of the
// account has Kind KindAccountDeviceAdded and no id.
type Payload struct {
	// Kind is "" for a message, KindMachine for a machine that needs the
	// user and KindAccountDeviceAdded for a new device of the account.
	Kind string `json:"kind,omitempty"`
	// ChatID is below 2^53 (ADR 0001).
	ChatID int64 `json:"chat_id,omitempty"`
	// MachineID and SessionID: the machine and its waiting thread ("" when
	// the agent did not say).
	MachineID int64  `json:"machine_id,omitempty"`
	SessionID string `json:"session_id,omitempty"`
	Title     string `json:"title"`
	Body      string `json:"body"`
	// Tag groups notifications: one per chat, as the in-app ones
	// ("chat:<id>"), one per machine ("machine:<id>"), and apart from it
	// one per machine for a usage hint ("machine-usage:<id>"), so none
	// replaces another; one per new device key of the account
	// ("account-device:<id>").
	Tag string `json:"tag"`
	// URL is the app path the notification opens.
	URL    string `json:"url"`
	Silent bool   `json:"silent"`
	// Timestamp is when the message was sent, in Unix milliseconds.
	Timestamp int64 `json:"ts"`
}

// notification is the push message of m for t.
func (s *Service) notification(m chat.PushMessage, t chat.PushTarget) webpush.Message {
	text, ok := copies[t.Locale]
	if !ok {
		text = copies[LocaleVI]
	}
	id := strconv.FormatInt(m.ChatID, 10)
	p := Payload{ChatID: m.ChatID, Tag: "chat:" + id, URL: "/c/" + id, Silent: t.Silent, Timestamp: m.At.UnixMilli()}
	switch {
	case m.SenderID != 0 && m.SenderID == s.newsBot.Load():
		// The news bot's chat title is its own name; its text never shows.
		p.Title, p.Body = m.SenderName, text.newsBot
		if !t.Preview {
			p.Title = s.cfg.AppName
		}
	case t.Preview:
		p.Title, p.Body = shownText(m, text)
	default:
		p.Title, p.Body = s.cfg.AppName, text.hidden
	}
	// Plain JSON of short strings: Marshal cannot fail, and the texts are
	// cut (chat.PushMessage.Text) well below webpush.PayloadMax.
	body, _ := json.Marshal(p)
	urgency := webpush.UrgencyNormal
	if m.ChatType == "private" {
		urgency = webpush.UrgencyHigh
	}
	return webpush.Message{Payload: body, TTL: messageTTL, Urgency: urgency, Topic: "chat" + id}
}

// shownText is the title and body of a notification that shows the
// message, as the in-app notification writes them: the chat title (the
// sender in a private chat), and in groups and channels the sender before
// the text.
func shownText(m chat.PushMessage, text copyText) (string, string) {
	title := m.ChatTitle
	if title == "" {
		title = m.SenderName
	}
	body := m.Text
	if body == "" {
		body = mediaLabel(m, text)
	}
	if m.ChatType != "private" && m.SenderName != "" {
		body = m.SenderName + ": " + body
	}
	return title, body
}

func mediaLabel(m chat.PushMessage, text copyText) string {
	switch m.MediaKind {
	case appv1.MediaKind_MEDIA_KIND_PHOTO:
		return text.photo
	case appv1.MediaKind_MEDIA_KIND_VIDEO:
		return text.video
	case appv1.MediaKind_MEDIA_KIND_AUDIO:
		if m.FileName != "" {
			return m.FileName
		}
		return text.audio
	case appv1.MediaKind_MEDIA_KIND_VOICE:
		return text.voice
	case appv1.MediaKind_MEDIA_KIND_DOCUMENT:
		if m.FileName != "" {
			return m.FileName
		}
		return text.file
	default:
		return text.hidden
	}
}

// KindMachine is Payload.Kind of a machine's "needs you" push.
const KindMachine = "machine"

// Kinds of MachineNotice.
const (
	MachineApproval = "approval"
	MachineQuestion = "question"
	// MachineUsageHint: a running session went past a usage rule. The notice
	// names the machine only, never the session, rule or numbers.
	MachineUsageHint = "usage_hint"
	// MachineAdvisorAnswer: Advisor answered a question while no device was
	// looking. The notice names the machine only, never the question.
	MachineAdvisorAnswer = "advisor_answer"
	// MachineKeyChanged: the machine refused to link to PeerID, whose key
	// changed (ADR 0048). Names the two machines only.
	MachineKeyChanged = "machine_key_changed"
	// MachineSSH: PeerID opened SSH into the machine (ADR 0048); Pending is
	// how many times since the last such push. Names the two machines only.
	MachineSSH = "machine_ssh"
	// MachineSessionMessage: a session of PeerID sent a message to the
	// session SessionID, which waits for the owner (ADR 0048); Pending is
	// how many wait. Names the two machines only, never the text.
	MachineSessionMessage = "session_message"
)

// MachineNotice is what a machine's push says (ADR 0013): the machine's name
// and the kind of request or event, never content.
type MachineNotice struct {
	MachineID   int64
	MachineName string
	// Kind is MachineApproval, MachineQuestion, MachineUsageHint,
	// MachineAdvisorAnswer or MachineKeyChanged.
	Kind string
	// PeerID and PeerName: the other machine of MachineKeyChanged, MachineSSH
	// and MachineSessionMessage.
	PeerID   int64
	PeerName string
	// Pending is how many requests wait on the machine; above 1 the push
	// gives the count instead of the kind.
	Pending   int
	SessionID string
	// Provider is the waiting thread's AI as the agent named it (checked by
	// the caller); "" when unknown or when merged notices named different AIs.
	Provider string
	At       time.Time
}

// aiNames are the names pushes give the agent's provider ids. The server
// never shows an agent's own text: an id not listed here reads as "AI".
var aiNames = map[string]string{
	"claude":      "Claude Code",
	"antigravity": "Antigravity",
}

// machineNotification is the push message of n in locale.
func (s *Service) machineNotification(n MachineNotice, locale string) webpush.Message {
	text, ok := copies[locale]
	if !ok {
		text = copies[LocaleVI]
	}
	id := strconv.FormatInt(n.MachineID, 10)
	if n.Kind == MachineUsageHint {
		p := Payload{Kind: KindMachine, MachineID: n.MachineID, Title: s.cfg.AppName,
			Body: fmt.Sprintf(text.usageHint, n.MachineName), Tag: "machine-usage:" + id, URL: "/machines/" + id + "/usage",
			Timestamp: n.At.UnixMilli()}
		payload, _ := json.Marshal(p)
		return webpush.Message{Payload: payload, TTL: usageHintTTL, Urgency: webpush.UrgencyNormal, Topic: "machineusage" + id}
	}
	if n.Kind == MachineAdvisorAnswer {
		p := Payload{Kind: KindMachine, MachineID: n.MachineID, Title: s.cfg.AppName,
			Body: fmt.Sprintf(text.advisorAnswer, n.MachineName), Tag: "machine-advisor:" + id, URL: "/machines/" + id,
			Timestamp: n.At.UnixMilli()}
		payload, _ := json.Marshal(p)
		return webpush.Message{Payload: payload, TTL: advisorAnswerTTL, Urgency: webpush.UrgencyNormal, Topic: "machineadvisor" + id}
	}
	if n.Kind == MachineSessionMessage {
		body := fmt.Sprintf(text.sessionMessage, n.MachineName, n.PeerName)
		if n.Pending > 1 {
			body = fmt.Sprintf(text.sessionMessageMany, n.MachineName, n.PeerName, n.Pending)
		}
		url := "/machines/" + id
		if n.SessionID != "" {
			url += "?session=" + n.SessionID
		}
		p := Payload{Kind: KindMachine, MachineID: n.MachineID, SessionID: n.SessionID, Title: s.cfg.AppName,
			Body: body, Tag: "session-message:" + id, URL: url, Timestamp: n.At.UnixMilli()}
		payload, _ := json.Marshal(p)
		return webpush.Message{Payload: payload, TTL: sessionMessageTTL, Urgency: webpush.UrgencyNormal, Topic: "sessionmessage" + id}
	}
	if n.Kind == MachineKeyChanged || n.Kind == MachineSSH {
		pair := id + "-" + strconv.FormatInt(n.PeerID, 10)
		body, tag, prefix, ttl := fmt.Sprintf(text.machineKeyChanged, n.MachineName, n.PeerName), "machine-key:", "machinekey", machineKeyChangedTTL
		if n.Kind == MachineSSH {
			tag, prefix, ttl = "machine-ssh:", "machinessh", machineSSHTTL
			body = fmt.Sprintf(text.machineSSH, n.MachineName, n.PeerName)
			if n.Pending > 1 {
				body = fmt.Sprintf(text.machineSSHMany, n.MachineName, n.PeerName, n.Pending)
			}
		}
		p := Payload{Kind: KindMachine, MachineID: n.MachineID, Title: s.cfg.AppName,
			Body: body, Tag: tag + pair, URL: "/machines/" + id, Timestamp: n.At.UnixMilli()}
		payload, _ := json.Marshal(p)
		// Two ids may pass the topic's 32 characters: the topic is a digest of the pair.
		sum := sha256.Sum256([]byte(pair))
		return webpush.Message{Payload: payload, TTL: ttl, Urgency: webpush.UrgencyNormal, Topic: prefix + hex.EncodeToString(sum[:11])}
	}
	ai, known := aiNames[n.Provider]
	if !known {
		ai = text.anyAI
	}
	var body string
	switch {
	case n.Pending > 1:
		body = fmt.Sprintf(text.machinePending, ai, n.MachineName, n.Pending)
	case n.Kind == MachineQuestion:
		body = fmt.Sprintf(text.machineQuestion, ai, n.MachineName)
	default:
		body = fmt.Sprintf(text.machineApproval, ai, n.MachineName)
	}
	url := "/machines/" + id
	if n.SessionID != "" {
		url += "?session=" + n.SessionID
	}
	p := Payload{Kind: KindMachine, MachineID: n.MachineID, SessionID: n.SessionID, Title: s.cfg.AppName, Body: body,
		Tag: "machine:" + id, URL: url, Timestamp: n.At.UnixMilli()}
	// Short strings: Marshal cannot fail, and the machine name is at most 64
	// characters, well below webpush.PayloadMax.
	payload, _ := json.Marshal(p)
	return webpush.Message{Payload: payload, TTL: machineTTL, Urgency: webpush.UrgencyHigh, Topic: "machine" + id}
}

// KindAccountDeviceAdded is Payload.Kind of the push telling the owner that
// a device key was added to the account (MachinesService.RegisterDevice).
const KindAccountDeviceAdded = "account_device_added"

// AccountDeviceNotice is what the "new device" push says: the device's name
// and platform as the device reported them.
type AccountDeviceNotice struct {
	// DeviceID is account_devices.id, which keeps each device's notification
	// apart.
	DeviceID int64
	Name     string
	Platform string
	At       time.Time
}

// accountDeviceNotification is the push message of n in locale.
func (s *Service) accountDeviceNotification(n AccountDeviceNotice, locale string) webpush.Message {
	text, ok := copies[locale]
	if !ok {
		text = copies[LocaleVI]
	}
	id := strconv.FormatInt(n.DeviceID, 10)
	p := Payload{Kind: KindAccountDeviceAdded, Title: s.cfg.AppName, Body: fmt.Sprintf(text.accountDevice, n.Name, n.Platform),
		Tag: "account-device:" + id, URL: "/machines", Timestamp: n.At.UnixMilli()}
	// The name is at most 64 characters and the platform 32: Marshal cannot
	// fail and the payload stays well below webpush.PayloadMax.
	payload, _ := json.Marshal(p)
	return webpush.Message{Payload: payload, TTL: accountDeviceTTL, Urgency: webpush.UrgencyHigh, Topic: "accountdevice" + id}
}

// KindInbox is Payload.Kind of the push telling the user that a chat needs
// an answer (Dialog.inbox_level went up to now). The service worker shows it
// as the chat's notification (tag "chat:<id>"), which a newer message of
// the chat replaces.
const KindInbox = "inbox"

// inboxTitleMax bounds the chat name in an inbox push, in characters.
const inboxTitleMax = 64

// InboxNotice is what the "needs an answer" push says: the chat's name,
// never a message.
type InboxNotice struct {
	ChatID int64
	Title  string
	At     time.Time
}

// inboxNotification is the push message of n in locale.
func (s *Service) inboxNotification(n InboxNotice, locale string) webpush.Message {
	text, ok := copies[locale]
	if !ok {
		text = copies[LocaleVI]
	}
	id := strconv.FormatInt(n.ChatID, 10)
	body := text.inboxNowUnnamed
	if title := cutName(strings.TrimSpace(n.Title)); title != "" {
		body = fmt.Sprintf(text.inboxNow, title)
	}
	p := Payload{Kind: KindInbox, ChatID: n.ChatID, Title: s.cfg.AppName, Body: body, Tag: "chat:" + id, URL: "/c/" + id,
		Timestamp: n.At.UnixMilli()}
	// The name is cut to inboxTitleMax characters: Marshal cannot fail and
	// the payload stays well below webpush.PayloadMax.
	payload, _ := json.Marshal(p)
	return webpush.Message{Payload: payload, TTL: inboxTTL, Urgency: webpush.UrgencyHigh, Topic: "inbox" + id}
}

// cutName cuts a chat name to inboxTitleMax characters, marking a cut with "…".
func cutName(name string) string {
	runes := []rune(name)
	if len(runes) <= inboxTitleMax {
		return name
	}
	return string(runes[:inboxTitleMax-1]) + "…"
}

// KindMetricAlert is Payload.Kind of the push telling the owner of a metric
// board that it has a new alert (ADR 0036). It names the kind of alert
// only: never a metric, a source, a board name or a number.
const KindMetricAlert = "metric_alert"

// metricAlertTTL is how long a push service keeps a metric alert push: the
// alert stays open on the board, a day-old push still helps.
const metricAlertTTL = 24 * time.Hour

// MetricAlertNotice is what a metric alert push says.
type MetricAlertNotice struct {
	// BoardID keeps each board's notification apart.
	BoardID int64
	// Kind is silence, swing or template_error.
	Kind string
	At   time.Time
}

// metricAlertNotification is the push message of n in locale.
func (s *Service) metricAlertNotification(n MetricAlertNotice, locale string) webpush.Message {
	text, ok := copies[locale]
	if !ok {
		text = copies[LocaleVI]
	}
	body, ok := text.metricAlert[n.Kind]
	if !ok {
		body = text.metricAlert["swing"]
	}
	id := strconv.FormatInt(n.BoardID, 10)
	p := Payload{Kind: KindMetricAlert, Title: s.cfg.AppName, Body: body, Tag: "metric-alert:" + id, Timestamp: n.At.UnixMilli()}
	// Fixed short strings: Marshal cannot fail.
	payload, _ := json.Marshal(p)
	return webpush.Message{Payload: payload, TTL: metricAlertTTL, Urgency: webpush.UrgencyNormal, Topic: "metricalert" + id}
}
