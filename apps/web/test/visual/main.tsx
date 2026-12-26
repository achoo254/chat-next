// Visual harness for render checks of the messaging UI: the real app and
// client core against the core's in-memory protocol server, in the browser.
// Test-only: never part of the production build. ?theme=dark|light forces a
// theme; the path picks the screen (/c/5001, /settings/privacy, ...);
// ?at=<screen> opens a screen by name (ids come from the seed, see SCREENS);
// ?open=<scenario> clicks through to a dialog or menu state (see SCENARIOS);
// an image on /__hold keeps the page's load event back until it is done (see
// vite.config.ts), so render checks capture the finished state. Every page
// then audits horizontal overflow (auditOverflow) and logs offenders as errors.
import { memoryDrafts, setDraftStore } from "../../src/kb/kb-drafts.ts";
import { kbPaths } from "../../src/kb/kb-paths.ts";
import { Code } from "@connectrpc/connect";
import { BridgeOutboxStatus, type BridgeOutboxItem } from "@achoo254/chat-proto/bridge";
import { ChatType, MemberRole } from "@achoo254/chat-proto/chats";
import { IncomingHookAuditAction, IncomingHookFormat } from "@achoo254/chat-proto/integrations";
import { EntityType, IncomingHookStopReason } from "@achoo254/chat-proto/messages";
import { openMemoryFactory } from "../../../../packages/platform-web/src/driver.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "../../src/app.tsx";
import { captureInstallPrompt } from "../../src/install-prompt.ts";
import "../../src/styles/fonts.css";
import "@achoo254/app-shell/tokens.css";
import "../../src/styles/app.css";
import { entity, seedDemo } from "../support/demo-data.ts";
import * as pictures from "../support/demo-images.ts";
import type { FixtureFile } from "../support/fake-chat.ts";
import { MediaKind } from "@achoo254/chat-proto/media";
import { KbState } from "@achoo254/chat-proto/kb";
import { addAttachments } from "../../src/messaging/media/media-state.ts";
import { fixtureConnector } from "../support/fake-chat.ts";
import { routerFetch } from "../support/router-fetch.ts";
import { FakeMachines } from "../support/fake-machines.ts";
import { DEMO_THREAD, installRemoteMachineDemo } from "../support/remote-machine-demo.ts";
import { navigate, paths } from "../../src/router.tsx";
import { aiPaths } from "../../src/machines/ai-paths.ts";
import { seedKbDemo } from "../support/kb-demo.ts";

const params = new URLSearchParams(window.location.search);
// Every page holds its load event until the scenario (if any) and the overflow audit ran.
const hold = new Image();
hold.alt = "";
hold.hidden = true;
hold.src = `/__hold?${Date.now()}`;
document.body.append(hold);
const theme = params.get("theme");
if (theme === "dark" || theme === "light") document.documentElement.dataset.theme = theme;

const demo = seedDemo();
const f = demo.fixture;
// The harness user is an operator, so the moderation queue renders (moderation.html#queue).
f.operator = true;
// A draft in the 1-1 chat with Quang Huy, as in mockups/chat.html#app.
window.localStorage.setItem(`chat:draft:${f.selfId}:${demo.ids.huy}`, "Chiều nay mình gửi bản sửa");
// A group you own with no other admin (#channel-owner-leave).
const owned = f.createChat(ChatType.GROUP, "Nhóm đọc sách", [f.selfId, demo.ids.users.minh, demo.ids.users.ha], { myRole: MemberRole.OWNER });
f.setRole(owned, f.selfId, MemberRole.OWNER);
f.send(demo.ids.users.minh, owned, "Tuần này đọc chương 3");
f.ownerNeedsAdmin.add(owned);
// Reaction pills on short messages (Telegram placement, inside the bubble): faces in this small group.
const okSeq = f.send(demo.ids.users.minh, owned, "ok");
const cSeq = f.send(f.selfId, owned, "c");
for (const user of [demo.ids.users.minh, demo.ids.users.ha]) f.react(user, owned, cSeq, "👍");
f.react(demo.ids.users.ha, owned, okSeq, "❤️");
f.react(f.selfId, owned, okSeq, "😂");
// Emoji at Telegram's sizes: a text with emoji, and emoji alone shown big without the bubble.
f.send(demo.ids.users.minh, owned, "Đọc xong rồi 😂 hay lắm 👍");
f.send(f.selfId, owned, "😂");
f.send(demo.ids.users.ha, owned, "🎉🎉");
// Bubble grouping (Telegram style): runs of own and others' messages across a day break,
// a reply, a link, a code span, mentions and reactions on both sides.
const cafe = f.createChat(ChatType.GROUP, "Góc cà phê", [f.selfId, demo.ids.users.lan, demo.ids.users.minh], { myRole: MemberRole.MEMBER });
const yesterday = BigInt(Math.floor(Date.now() / 1000) - 86_400);
f.send(demo.ids.users.lan, cafe, "Chào cả nhà", { date: yesterday });
f.send(demo.ids.users.lan, cafe, "Mai họp lúc mấy giờ nhỉ?", { date: yesterday });
f.send(f.selfId, cafe, "9 giờ nhé, phòng họp tầng 3", { date: yesterday });
const docsText = "Tài liệu thiết kế ở https://docs.example.com/thiet-ke nhé";
const docsLink = f.send(demo.ids.users.minh, cafe, docsText, { entities: [entity(EntityType.URL, docsText, "https://docs.example.com/thiet-ke")] });
const perfText = "Nhớ chạy pnpm perf trước khi đẩy code";
f.send(demo.ids.users.minh, cafe, perfText, { entities: [entity(EntityType.CODE, perfText, "pnpm perf")] });
f.send(f.selfId, cafe, "Ok, để mình xem", { replyToSeq: BigInt(docsLink) });
const doneText = "Đã chạy xong, ngân sách vẫn ổn. Link kết quả: https://ci.example.com/run/42 và lệnh pnpm perf ra 142 KB, @lananh xem giúp";
const done = f.send(f.selfId, cafe, doneText, {
	entities: [
		entity(EntityType.URL, doneText, "https://ci.example.com/run/42"),
		entity(EntityType.CODE, doneText, "pnpm perf"),
		entity(EntityType.MENTION, doneText, "@lananh"),
	],
});
for (const user of [demo.ids.users.lan, demo.ids.users.minh]) f.react(user, cafe, done, "👍");
f.send(f.selfId, cafe, "Một tin dài hơn để xem thời gian nằm gọn ở góc dưới bên phải của bong bóng khi chữ xuống dòng nhiều lần.");
const thanksText = "@ductrung tuyệt, cảm ơn nhé";
const thanks = f.send(demo.ids.users.lan, cafe, thanksText, { entities: [entity(EntityType.MENTION, thanksText, "@ductrung")], replyToSeq: BigInt(done) });
f.react(f.selfId, cafe, thanks, "❤️");
f.send(demo.ids.users.lan, cafe, "Chiều mình gửi bản màu mới");
// A link whose text names another domain (#external-link, right frame).
const lure = "Khuyến mãi ở hoandat.com/khuyen-mai nhé";
f.send(demo.ids.users.minh, demo.ids.ops, lure, {
	entities: [entity(EntityType.TEXT_LINK, lure, "hoandat.com/khuyen-mai", { url: "https://hoandat-qua.example.net/nhan?id=8812" })],
});
// Someone who refuses both being added and messages from you (#add-members).
const nam = f.addUser("Hoàng Nam", { username: "hoangnam" });
f.refusesGroups.add(nam);
f.refusesMessages.add(nam);
// A channel you own, with a long invite link (#chat-admin, info panel).
const announcements = f.createChat(ChatType.CHANNEL, "Thông báo vận hành hệ thống", [f.selfId, demo.ids.users.minh, demo.ids.users.ha, demo.ids.users.huy, demo.ids.users.lan], {
	myRole: MemberRole.OWNER,
	about: "Lịch bảo trì, sự cố và bản phát hành của các dịch vụ nội bộ: auth, chat, mail, lưu trữ. Chỉ admin đăng bài.",
});
f.setRole(announcements, f.selfId, MemberRole.OWNER);
f.setRole(announcements, demo.ids.users.minh, MemberRole.ADMIN);
f.send(f.selfId, announcements, "", { action: { kind: { case: "chatCreated", value: { title: "Thông báo vận hành hệ thống" } } } });
f.send(f.selfId, announcements, "Tối thứ Bảy 22:00 bảo trì cụm lưu trữ, dự kiến 30 phút.");
// Short own posts, an emoji-only post and one with a link preview: their hover
// actions must stay inside the message list (no horizontal scrollbar).
const shortPosts = ["c", "csa", "asd", "🎉"].map((text) => f.send(f.selfId, announcements, text));
// Channel pills show counts; several emoji on the shortest post.
for (const emoji of ["👍", "❤️", "😂"]) f.react(demo.ids.users.minh, announcements, shortPosts[0] ?? 0, emoji);
f.react(demo.ids.users.ha, announcements, shortPosts[1] ?? 0, "🙏");
const appLink = "https://chat.hoandat.com";
f.send(f.selfId, announcements, appLink, {
	entities: [entity(EntityType.URL, appLink, appLink)],
	linkPreview: { url: appLink, siteName: "chat.hoandat.com", title: "Chat", description: "Nhắn tin nhanh trên web, điện thoại và máy tính." },
});
f.inviteLinks.set(announcements, [
	{
		$typeName: "app.v1.InviteLink",
		link: "https://chat.hoandat.com/join/V-puXq3hT9mZ2cLk8RbkVUp",
		creatorId: BigInt(f.selfId),
		expiresAt: 0n,
		usageLimit: 0,
		usageCount: 3,
		revoked: false,
	},
]);
// Three pinned messages in Vận hành hệ thống ("Tin ghim 3/3", #pin-message),
// a recalled message (#message-kinds) and a chip with four reactors (#rich-messages).
f.server.pin(demo.ids.ops, demo.ids.codeSeq, true);
f.server.pin(demo.ids.ops, demo.ids.mineSeq, true);
for (const user of [demo.ids.users.huy, demo.ids.users.lan, demo.ids.users.minh, demo.ids.users.ha]) f.react(user, demo.ids.ops, demo.ids.codeSeq, "🔥");
const recalledSeq = f.send(demo.ids.users.minh, demo.ids.ops, "Tin gửi nhầm");
f.server.deleteMessages(demo.ids.users.minh, demo.ids.ops, [recalledSeq]);
// Incoming webhooks (integrations.html): a group you administer with alert
// messages (fields, code blocks, URL buttons, one resolved in place) and its
// hooks in every state, with counters, failed requests and a log.
const alerts = f.createChat(ChatType.GROUP, "Cảnh báo hạ tầng", [f.selfId, demo.ids.users.minh, demo.ids.users.lan, demo.ids.users.huy], { myRole: MemberRole.ADMIN });
f.setRole(alerts, f.selfId, MemberRole.ADMIN);
f.send(demo.ids.users.lan, alerts, "Nhóm nhận cảnh báo tự động của hạ tầng.");
const disk =
	"Firing Ổ đĩa sắp đầy trên db-02.example.invalid\n🖥️ Máy chủ: db-02.example.invalid\n📊 Đã dùng: 94% (ngưỡng 90%)\n🕘 Bắt đầu: 09:42, 14/10\n🏷️ Nhãn: env=prod team=ops\ndf -h /var/lib/postgresql\npg_archivecleanup /var/lib/postgresql/wal \\\n  000000010000002A000000F3";
f.postIntegration(alerts, "Giám sát máy chủ", disk, {
	entities: [
		entity(EntityType.BOLD, disk, "Firing"),
		entity(EntityType.CODE, disk, "env=prod team=ops"),
		entity(EntityType.PRE, disk, "df -h /var/lib/postgresql", { language: "Kiểm tra nhanh" }),
		entity(EntityType.PRE, disk, "pg_archivecleanup /var/lib/postgresql/wal \\\n  000000010000002A000000F3", { language: "Dọn WAL đã lưu trữ" }),
	],
	buttons: [
		[
			{ text: "Mở runbook", url: "https://runbook.example.com/disk-full-with-a-rather-long-path-segment" },
			{ text: "Dashboard", url: "https://grafana.example.com/d/db" },
		],
		[{ text: "Tắt tiếng 1 giờ trên Alertmanager", url: "https://alertmanager.example.com/#/silences/new" }],
	],
});
const cpu = "Firing CPU cao trên lab-174\n📊 Giá trị: 93% trong 5 phút";
const cpuSeq = f.postIntegration(alerts, "Alertmanager prod", cpu, { entities: [entity(EntityType.BOLD, cpu, "Firing")] });
const cpuResolved = "Resolved CPU cao trên lab-174\n🕘 Thời gian: firing 09:42 → resolved 10:05";
f.editIntegration(alerts, cpuSeq, cpuResolved, true, [entity(EntityType.BOLD, cpuResolved, "Resolved")]);
f.postIntegration(alerts, "Jenkins build", "Build chat-server #318 thành công", { silent: true });

const hooks = f.integrations;
const grafana = hooks.seed(alerts, { name: "Grafana prod", format: IncomingHookFormat.GRAFANA, createdBy: demo.ids.users.huy, lastUsedAt: hooks.now - 300 });
const rotating = hooks.seed(alerts, { name: "Alertmanager prod", format: IncomingHookFormat.ALERTMANAGER, createdBy: demo.ids.users.lan, lastUsedAt: hooks.now - 60, graceLeft: 6 * 86_400 + 23 * 3600 });
const gitlab = hooks.seed(alerts, { name: "GitLab ops/deploy", format: IncomingHookFormat.GITLAB, createdBy: demo.ids.users.minh, lastUsedAt: hooks.now - 26 * 3600 });
hooks.autoDisable(gitlab);
hooks.seed(alerts, { name: "Jenkins build", format: IncomingHookFormat.NATIVE, silent: true, lastUsedAt: hooks.now - 120 });
// An admin turned a webhook off (#hook-disabled, right pane: the system line of a stopped webhook).
f.server.postService(alerts, demo.ids.users.lan, {
	kind: { case: "incomingHookStopped", value: { hookName: "Uptime Kuma", reason: IncomingHookStopReason.DISABLED } },
});
hooks.counters.set(grafana, {
	accepted: 1284,
	delivered: 1201,
	failures: [
		{ reason: "rate_limited", count: 3, lastAt: hooks.now - 900 },
		{ reason: "payload_too_large", count: 2, lastAt: hooks.now - 5400 },
		{ reason: "url_not_allowed", count: 1, lastAt: hooks.now - 30 * 3600 },
		{ reason: "invalid_json", count: 1, lastAt: hooks.now - 34 * 3600 },
	],
});
hooks.addDeadLetter(grafana, "invalid_json", "invalid character '}' looking for beginning of object key string", '{"status": "firing", "alerts": [}');
hooks.addDeadLetter(grafana, "url_not_allowed", "button url uses a scheme that is not allowed: ftp", '{"text": "Xem log", "buttons": [{"text": "Log", "url": "ftp://logs.example.invalid/very/long/path/that/keeps/going/and/going/without/any/break/at/all"}]}');
hooks.seedAudit(grafana, [
	{ actorId: demo.ids.users.huy, action: IncomingHookAuditAction.CREATED, detail: "grafana", ago: 9 * 86_400 },
	{ actorId: demo.ids.users.lan, action: IncomingHookAuditAction.SECRET_ROTATED, ago: 2 * 86_400 },
]);
hooks.seedAudit(rotating, [{ actorId: demo.ids.users.lan, action: IncomingHookAuditAction.SECRET_ROTATED, ago: 3600 }]);

// Media (mockups/media.html): a group with photos, a video, an album, a
// file, a voice message, a link preview with its photo and a recalled
// photo. Pictures are small generated PNGs; ?open=upload keeps uploads
// running (parts after the third never finish) and refuses videos.
const media = f.enableMedia();
const decode = (base64: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const PICS = [
	[pictures.PICTURE_0_FULL, pictures.PICTURE_0_THUMB],
	[pictures.PICTURE_1_FULL, pictures.PICTURE_1_THUMB],
	[pictures.PICTURE_2_FULL, pictures.PICTURE_2_THUMB],
	[pictures.PICTURE_3_FULL, pictures.PICTURE_3_THUMB],
] as const;
const picture = (index: number, width = 1200, height = 900): FixtureFile => {
	const [full = "", thumb = ""] = PICS[index % PICS.length] ?? [];
	return { kind: "photo", mimeType: "image/png", bytes: decode(full), inlineThumb: decode(thumb), width, height, sizes: ["s", "m", "x"] };
};
// Two sticker packs, and one whose pictures are not copied yet.
for (const [setName, title, count] of [["tieude_dev", "Tiểu Đệ dân dev · hoandat", 22], ["MyCats", "Mèo", 4], ["Waiting", "Đang chờ", 0]] as const) {
	f.stickerPacks.push({
		setName,
		title,
		builtIn: setName === "tieude_dev",
		pending: 0,
		stickers: Array.from({ length: count }, (_, i) => ({ position: i + 1, documentId: "", emoji: "👋", media: f.addFile(0, picture(i + count, 512, 384)) })),
	});
}
const design = f.createChat(ChatType.GROUP, "Thiết kế sản phẩm", [f.selfId, demo.ids.users.lan, demo.ids.users.huy, demo.ids.users.minh], { myRole: MemberRole.ADMIN });
f.send(demo.ids.users.lan, design, "Gửi mọi người ảnh chụp màn đăng nhập mới nhé.");
f.sendFile(demo.ids.users.lan, design, picture(0), "Dashboard sau nâng cấp.");
f.sendFile(demo.ids.users.huy, design, { ...picture(2, 1280, 720), kind: "video", mimeType: "video/mp4", duration: 134_000, sizes: ["m"] }, "Demo luồng đăng nhập mới.");
for (const index of [0, 1, 2, 3]) f.sendFile(demo.ids.users.lan, design, picture(index), index === 0 ? "Bốn màn trước khi nâng cấp." : "", 4242);
f.sendFile(demo.ids.users.minh, design, { kind: "document", name: "bao-cao-van-hanh-q3.pdf", mimeType: "application/pdf", bytes: new Uint8Array(2_516_582) });
const wave = Uint8Array.from({ length: 100 }, (_, i) => Math.round(128 + 120 * Math.sin(i / 3) * Math.cos(i / 11)));
f.sendFile(demo.ids.users.huy, design, { kind: "voice", mimeType: "audio/ogg", bytes: new Uint8Array(4000), duration: 27_000, waveform: wave });
const statusUrl = "https://status.example.com";
f.send(f.selfId, design, statusUrl, {
	entities: [entity(EntityType.URL, statusUrl, statusUrl)],
	linkPreview: { url: statusUrl, siteName: "status.example.com", title: "Trạng thái dịch vụ", description: "Mọi hệ thống hoạt động bình thường.", photo: f.addFile(0, picture(1)) },
});
f.sendFile(f.selfId, design, picture(1, 900, 1600), "Màn hình điện thoại");
// Recalled last: the fixture numbers the next message after the newest one left.
const recalledPhoto = f.sendFile(demo.ids.users.minh, design, picture(3), "Ảnh gửi nhầm");
f.server.deleteMessages(demo.ids.users.minh, design, [recalledPhoto]);
if (params.get("open") === "search-error") f.searchFailure = Code.Unavailable;
if (params.get("open") === "upload") {
	media.refuse.add(MediaKind.VIDEO);
	const put = media.http.put;
	let parts = 0;
	media.http.put = (url, body, signal) => (++parts <= 3 ? put(url, body, signal) : new Promise(() => undefined));
}

// Developer Console (mockups/console.html): a bot on a failing webhook, one on long poll.
const consoleNow = Math.floor(Date.now() / 1000);
const hookedBot = f.bots.seed("Deploy Ops Bot", "deploy_ops_bot", {
	tokenSecret: "s",
	tokenIssuedAt: f.bots.now,
	webhookUrl: "https://deploy.hoandat.com/chat/updates",
	webhookSecret: "s",
	delivery: {
		pending: 12,
		lastError: "http_502",
		lastErrorAt: consoleNow - 60,
		lastSuccessAt: consoleNow - 120,
		lastSuccessMs: 84,
		openConnections: 3,
		received: 12480,
		delivered: 12431,
		failed: 37,
		deadLettered: 4,
	},
});
const pollingBot = f.bots.seed("Báo cáo doanh thu hằng ngày", "report_daily_bot", {
	tokenSecret: "s",
	tokenIssuedAt: f.bots.now,
	lastUpdateAt: consoleNow - 300,
	description: "Gửi báo cáo doanh thu mỗi sáng cho nhóm Kinh doanh.",
});

// Inline mode (mockups/bots.html#inline-mode): a bot listing showtimes, six a page, ten in all.
const inlineBot = f.bots.seed("Lịch chiếu", "lich_chieu_bot", { owned: false });
f.setInlinePlaceholder(inlineBot, "Tên phim hoặc rạp…");
const SHOWTIMES = ["Dune: Phần Hai", "Lật Mặt 7", "Mai", "Đào, Phở và Piano", "Kung Fu Panda 4", "Godzilla x Kong", "Inside Out 2", "Cám", "Làm Giàu Với Ma", "Ma Da"];
f.bots.inline.set(inlineBot, () =>
	SHOWTIMES.map((title, n) => ({ id: `s${n}`, title, description: `${19 + (n % 4)}:${n % 2 === 0 ? "15" : "45"} · CGV Vincom Bà Triệu`, text: `${title} lúc 20:15` })),
);
f.bots.inlinePageSize = 6;

// ?at= names a screen whose path holds an id the seed assigns.
const kbDemo = seedKbDemo(f.selfId);
const SCREENS: Record<string, string> = {
	ops: `/c/${demo.ids.ops}`,
	owned: `/c/${owned}`,
	cafe: `/c/${cafe}`,
	forum: `/c/${demo.ids.forum}`,
	lan: `/c/${demo.ids.lanAnh}`,
	"bridge-media": `/c/${demo.ids.lanAnh}`,
	admin: `/c/${demo.ids.ops}/admin`,
	banned: `/c/${demo.ids.ops}/admin/banned`,
	contact: `/contacts/${demo.ids.users.lan}`,
	channel: `/c/${announcements}`,
	"channel-media": `/c/${announcements}`,
	"channel-admin": `/c/${announcements}/admin`,
	bot: `/c/${demo.ids.bot}`,
	alerts: `/c/${alerts}`,
	hooks: `/c/${alerts}/admin/hooks`,
	"hook-new": `/c/${alerts}/admin/hooks/new`,
	hook: `/c/${alerts}/admin/hooks/${grafana}`,
	"hook-rotating": `/c/${alerts}/admin/hooks/${rotating}`,
	"hook-disabled": `/c/${alerts}/admin/hooks/${gitlab}`,
	report: "/moderation/20481",
	"report-actions": "/moderation/20481/actions",
	media: `/c/${design}`,
	"console-profile": `/console/${pollingBot}`,
	"console-token": `/console/${pollingBot}/token`,
	"console-webhook": `/console/${hookedBot}/updates`,
	"console-poll": `/console/${pollingBot}/updates`,
	"console-stats": `/console/${hookedBot}/stats`,
	// Settings › Thông báo with the device's Web Push card; Settings › Cài ứng dụng with the browser's offer.
	"settings-notifications": "/settings/notifications",
	"settings-app": "/settings/app",
	// The shared language and theme switches (@achoo254/app-shell) in Settings › Giao diện.
	"settings-appearance": "/settings/appearance",
	"settings-mcp": "/settings/mcp",
	// Settings › Kết nối ứng dụng with a connected Telegram account (test/support/fake-bridge.ts seedDemo).
	"settings-bridge": "/settings/bridge",
	// A chat that sends on to Telegram: the note above the composer, a message that failed and one still waiting.
	"bridge-chat": `/c/${demo.ids.lanAnh}`,
	// AI Agent with a paired demo machine, an unpaired and an offline one (test/support/remote-machine-demo.ts):
	// a session, the "Cần bạn" home, an unpaired machine's board, the machines page, a machine's board, "Thêm máy này".
	"machine-chat": paths.machineSession("1", DEMO_THREAD),
	// A session its terminal holds: chat still writes (sending moves it back), the bar above the composer says so.
	"machine-held": paths.machineSession("1", "demo-held"),
	"machine-limit": paths.machineSession("1", "demo-running"),
	// Claude waits for the user on the machine's browser; a page asked for a passkey.
	"machine-takeover": paths.machineSession("1", "demo-idle"),
	"machine-passkey": paths.machineSession("1", "demo-idle"),
	"machine-home": paths.machines(),
	// A chat opened cold with the demo machine paired: Advisor's mascot asks it from outside the AI Agent screens.
	"machine-in-chat": `/c/${demo.ids.ops}`,
	"machine-need": aiPaths.need,
	"machine-unpaired": paths.machine("2"),
	// An offline machine's board: what to do on it, step by step.
	"machine-offline": paths.machine("3"),
	"machine-list": aiPaths.manage,
	"machine-sessions": paths.machine("1"),
	// The machine's terminal: the dock with a shell on the relay (the fake machine has no direct path).
	"machine-terminal": paths.machineTerminal("1"),
	// A session with no turn running in chat: the machine opens its AI in the terminal (the demo thread waits mid-turn, so its terminal waits for the turn).
	"machine-session-terminal": "/ai/1/s/demo-hi/terminal",
	// A session with nothing in it yet; a session at its terminal whose details have not arrived (the opening scene stays).
	"machine-session-empty": paths.machineSession("1", "demo-hi"),
	"machine-terminal-loading": "/ai/1/s/demo-missing/terminal",
	"machine-info": paths.machineInfo("1"),
	// "Tài khoản AI" of the demo machine: a Claude block and an Antigravity block.
	"machine-ai-accounts": paths.machineAccounts("1"),
	// "Hiệu quả" of the demo folder (test/support/fake-usage.ts).
	"machine-usage": `/ai/1/usage/${encodeURIComponent("local:chat-next")}`,
	"machine-add": paths.machinesAdd(),
	// Knowledge (test/support/kb-demo.ts), on only for these screens so the others keep their rail.
	kb: paths.kb(),
	"kb-doc": kbPaths.doc(kbDemo.ids.heater),
	"kb-hidden": kbPaths.doc(kbDemo.ids.warranty),
	"kb-search": kbPaths.search(),
	"kb-tag": kbPaths.tag("Docker"),
	"kb-uploads": kbPaths.uploads(),
	"kb-trash": kbPaths.trash(),
	"kb-gone": kbPaths.doc("0f1e2d3c-4b5a-4968-8776-655443322110"),
	"kb-read-only": kbPaths.doc(kbDemo.ids.heater),
	"kb-save": `/c/${demo.ids.ops}`,
	"kb-edit": kbPaths.edit(kbDemo.ids.heater),
	"kb-conflict": kbPaths.edit(kbDemo.ids.heater),
	"kb-new": kbPaths.newNote(),
	"kb-history": kbPaths.history(kbDemo.ids.heater),
	"kb-memory": kbPaths.memory(kbDemo.undoToken),
	"kb-drafts": kbPaths.drafts(),
	"kb-signout": paths.kb(),
	"kb-pdf": kbPaths.doc(kbDemo.ids.warranty),
	"kb-pdf-blocked": kbPaths.doc(kbDemo.ids.warranty),
	"kb-present": kbPaths.present(kbDemo.ids.heater),
	"kb-present-steps": kbPaths.present(kbDemo.ids.heater, 5),
	"kb-shared-files": `/c/${design}`,
};
const at = params.get("at");
kbDemo.kb.disabled = at?.startsWith("kb") !== true;
if (at === "kb-read-only") kbDemo.kb.state = KbState.CHAT_READ;
// A PDF shows in a frame here as nothing: the harness has no PDF viewer and no media host.
kbDemo.kb.inlinePdfUrl = () => "about:blank";
if (at === "kb-pdf-blocked") {
	const warranty = kbDemo.kb.docs.get(kbDemo.ids.warranty)?.doc.file;
	if (warranty !== undefined) {
		warranty.pdfCheck = "active";
		kbDemo.kb.fileTexts.set(warranty.id, "PHIẾU BẢO HÀNH\nMáy nước nóng gián tiếp 30 lít\n\nBảo hành bình chứa 5 năm, linh kiện điện 2 năm.\nKhông bảo hành khi tự ý tháo lắp hoặc dùng nguồn điện sai quy định.");
	}
}
if (at === "kb-shared-files") window.localStorage.setItem(`kb:access:${f.selfId}`, "rw");
if (!kbDemo.kb.disabled) window.localStorage.setItem(`kb:access:${f.selfId}`, at === "kb-read-only" ? "r" : "rw");
// Edits kept on this device: one made from the heater's version 1 (now 2 on the server: a conflict) and a new note.
if (at === "kb-conflict" || at === "kb-drafts" || at === "kb-signout") {
	const drafts = memoryDrafts();
	setDraftStore(drafts);
	const heater = kbDemo.kb.docs.get(kbDemo.ids.heater);
	void drafts.put({
		userId: f.selfId,
		key: kbDemo.ids.heater,
		documentId: kbDemo.ids.heater,
		baseVersion: 1,
		title: heater?.doc.title ?? "",
		markdown: `${heater?.markdown ?? ""}\n\nChụp ảnh thanh magie trước khi thay.`,
		opId: "demo-op",
		updatedAt: Date.now() - 600_000,
	});
	if (at !== "kb-conflict") {
		void drafts.put({ userId: f.selfId, key: "new:demo", documentId: "", baseVersion: 0, title: "Danh sách mua sắm Tết", markdown: "- Bánh chưng", opId: "demo-new", updatedAt: Date.now() - 60_000 });
	}
}
if (at === "settings-bridge") f.bridge.seedDemo();
if (at === "bridge-chat") {
	f.bridge.seedTwoWay(demo.ids.lanAnh);
	const failed = f.send(f.selfId, demo.ids.lanAnh, "Tin này chưa sang Telegram được");
	const waiting = f.send(f.selfId, demo.ids.lanAnh, "Tin này đang chờ gửi");
	const item = (seq: number, status: BridgeOutboxStatus, lastError: string): BridgeOutboxItem => ({
		$typeName: "app.v1.BridgeOutboxItem",
		seq: BigInt(seq),
		op: "send",
		status,
		lastError,
		attempts: 1,
	});
	f.bridge.outbox.set(demo.ids.lanAnh, [item(failed, BridgeOutboxStatus.FAILED, "not allowed"), item(waiting, BridgeOutboxStatus.PENDING, "")]);
}
if (at === "bridge-media") {
	// Nothing beside a picture or voice message may widen its bubble: a failed-send note, a long caption, a quote, reactions.
	const chatId = demo.ids.lanAnh;
	f.bridge.seedTwoWay(chatId, "zalo");
	const long = "Một chú thích dài hơn bề ngang của ảnh để xem chữ có xuống dòng theo ảnh hay không.";
	const quoted = f.send(demo.ids.users.lan, chatId, long);
	const tall = f.sendFile(f.selfId, chatId, picture(1, 900, 1600), long);
	const narrow = f.sendFile(f.selfId, chatId, picture(3, 400, 1800));
	f.react(demo.ids.users.lan, chatId, narrow, "👍");
	const theirs = f.sendFile(demo.ids.users.lan, chatId, picture(0), long, 0, { replyToSeq: BigInt(quoted) });
	f.react(f.selfId, chatId, theirs, "❤️");
	const first = f.sendFile(f.selfId, chatId, picture(2), "", 4343);
	f.sendFile(f.selfId, chatId, { ...picture(3), kind: "video", mimeType: "video/mp4", duration: 2000, sizes: ["m"] }, "", 4343);
	const voice = f.sendFile(f.selfId, chatId, { kind: "voice", mimeType: "audio/ogg", bytes: new Uint8Array(4000), duration: 27_000, waveform: wave });
	const failed = (seq: number): BridgeOutboxItem => ({
		$typeName: "app.v1.BridgeOutboxItem",
		seq: BigInt(seq),
		op: "send",
		status: BridgeOutboxStatus.FAILED,
		lastError: "file_not_sendable",
		attempts: 1,
	});
	f.bridge.outbox.set(chatId, [failed(tall), failed(narrow), failed(first), failed(voice)]);
}
if (at === "channel-media") {
	// Posts with a picture or voice message are as wide as it; a text post keeps its column.
	const long = "Một bài có chú thích dài hơn bề ngang của ảnh để xem chữ có xuống dòng theo ảnh hay không.";
	f.send(f.selfId, announcements, long);
	const post = f.sendFile(f.selfId, announcements, picture(1, 900, 1600), long);
	for (const emoji of ["👍", "❤️"]) f.react(demo.ids.users.minh, announcements, post, emoji);
	f.sendFile(f.selfId, announcements, { kind: "voice", mimeType: "audio/ogg", bytes: new Uint8Array(4000), duration: 27_000, waveform: wave }, long);
}
if (at === "settings-app") {
	// The browser offers to install (beforeinstallprompt); the harness has no manifest to make it do so.
	captureInstallPrompt();
	window.dispatchEvent(
		Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
			prompt: () => Promise.resolve(),
			userChoice: Promise.resolve({ outcome: "dismissed" }),
		}),
	);
}
const screenPath = at === null ? undefined : SCREENS[at];
if (screenPath !== undefined) {
	// A #fragment of the screen's address goes after the harness's own query.
	const [pathOnly = "", fragment] = screenPath.split("#");
	window.history.replaceState(null, "", `${pathOnly}${window.location.search}${fragment === undefined ? "" : `#${fragment}`}`);
}

const container = document.getElementById("root");
if (container === null) throw new Error("harness is missing #root");
const machines = new FakeMachines();
// The demo machine (with its key in the directory) is listed before the screens look for it.
const machinesReady = at?.startsWith("machine-") === true ? installRemoteMachineDemo(machines) : Promise.resolve("");
if (at === "add-project-hosts") {
	// The dialog alone, with several online machines (?hosts=2 or 3).
	void import("./add-project-hosts.tsx").then(({ AddProjectHosts }) =>
		createRoot(container).render(
			<StrictMode>
				<AddProjectHosts count={params.get("hosts") === "3" ? 3 : 2} />
			</StrictMode>,
		),
	);
} else void machinesReady.then(() =>
	createRoot(container).render(
		<StrictMode>
			<App
				rpcFetch={routerFetch((router) => {
					f.routes(router);
					machines.routes(router);
					kbDemo.kb.routes(router);
				})}
				messagingConnector={fixtureConnector(f, openMemoryFactory)}
			/>
		</StrictMode>,
	),
);

// ------------------------------------------------------------- scenarios

const TIMEOUT_MS = 15_000;

function find<T extends Element>(test: () => T | null | undefined): Promise<T> {
	return new Promise((resolve, reject) => {
		const started = Date.now();
		const poll = () => {
			const found = test();
			if (found !== null && found !== undefined) resolve(found);
			else if (Date.now() - started > TIMEOUT_MS) reject(new Error("harness: element not found"));
			else setTimeout(poll, 50);
		};
		poll();
	});
}

function byName(selector: string, name: string | RegExp, root: ParentNode = document): Element | undefined {
	return [...root.querySelectorAll(selector)].find((element) => {
		const label = element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "";
		return typeof name === "string" ? label === name : name.test(label);
	});
}

async function click(selector: string, name: string | RegExp): Promise<void> {
	const element = await find(() => byName(selector, name));
	if (element instanceof HTMLElement) element.click();
}

async function contextMenu(selector: string, text: string): Promise<void> {
	const target = await find(() => [...document.querySelectorAll(selector)].find((element) => element.textContent?.includes(text)));
	const rect = target.getBoundingClientRect();
	target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rect.left + 40, clientY: rect.top + 20 }));
}

/** Opens the demo session's workspace panel from the header and waits for its tree. */
async function openWorkspacePanel(): Promise<void> {
	await find(() => document.querySelector(".mx-status .mx-mode"));
	const toggle = await find(() => document.querySelector<HTMLElement>("[data-id=session-panel-toggle]"));
	toggle.click();
	await find(() => document.querySelector(".ws-tree [role=treeitem] .ws-name"));
}

/** The Explorer's row of `name`. */
function rowNamed(name: string): HTMLElement | undefined {
	return [...document.querySelectorAll<HTMLElement>(".ws-tree [role=treeitem]")].find((row) => row.querySelector(".ws-name")?.textContent === name);
}

async function clickRow(name: string): Promise<void> {
	(await find(() => rowNamed(name))).click();
}

/** Types into a React-controlled input (the native setter, then an input event). */
async function type(selector: string, text: string): Promise<void> {
	const input = await find(() => document.querySelector<HTMLInputElement>(selector));
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
	setter?.call(input, text);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Every message's hover actions shown at once; the list must still not scroll sideways. */
async function showAllActions(): Promise<void> {
	await find(() => document.querySelector(".messages .msg.mine .msg-actions"));
	for (const actions of document.querySelectorAll<HTMLElement>(".messages .msg-actions")) actions.style.setProperty("opacity", "1");
	document.querySelector(".messages .lp")?.scrollIntoView({ block: "center" });
}

async function openInfo(): Promise<void> {
	await find(() => document.querySelector(".convo-head"));
	if (document.querySelector("aside.info") === null) await click("button", "Thông tin chat");
	await find(() => document.querySelector("aside.info .info-head"));
}

/** A small PNG made here, as a pasted screenshot would be. */
async function pngFile(name: string): Promise<File> {
	const canvas = document.createElement("canvas");
	canvas.width = 320;
	canvas.height = 200;
	const c = canvas.getContext("2d");
	if (c !== null) {
		c.fillStyle = "#e9eefc";
		c.fillRect(0, 0, 320, 200);
		c.fillStyle = "#2f6bff";
		c.fillRect(24, 24, 120, 80);
		c.fillStyle = "#ffb020";
		c.fillRect(170, 60, 120, 110);
	}
	const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
	return new File([blob ?? new Blob()], name, { type: "image/png" });
}

/** Drops files on the session, as the user dragging them from the system would. */
async function dropFiles(files: File[]): Promise<void> {
	const chat = await find(() => document.querySelector<HTMLElement>(".mx-chat"));
	await find(() => document.querySelector(".mx-attach-btn"));
	const data = new DataTransfer();
	for (const file of files) data.items.add(file);
	chat.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: data }));
	chat.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data }));
}

/** Types into a message box (an editor, not a textarea) as the keyboard would, the caret at the end. */
function typeInto(field: HTMLElement, text: string): void {
	field.focus();
	document.execCommand("insertText", false, text);
}

/** Sessions on the fake machine's terminal (a shell, two AIs, one ended), shown on the machine's page. */
async function seedTerminalSessions(onMachinePage = true): Promise<void> {
	type FakeSession = { title: string; exited: { code: number; signal: number } | null; createdAt: number; cwd: string };
	type Fake = { open(cols?: number, rows?: number, cwd?: string): number; sessions: Map<number, FakeSession>; aiThreads: Map<number, string> };
	const fake = (window as unknown as { __fakeTerminal?: Fake }).__fakeTerminal;
	if (fake === undefined) throw new Error("harness: no fake terminal");
	const hour = 3_600_000;
	const add = (title: string, cwd: string, hoursAgo: number, thread = "") => {
		const id = fake.open(80, 24, cwd);
		const s = fake.sessions.get(id);
		if (s !== undefined) Object.assign(s, { title, createdAt: Date.now() - hoursAgo * hour });
		if (thread !== "") fake.aiThreads.set(id, thread);
		return id;
	};
	add("", "D:\\CONG VIEC\\hoandat-app\\chat-next", 13, "demo-idle");
	add("pnpm dev", "D:\\CONG VIEC\\hoandat-app\\chat-next\\apps\\web", 5);
	add("✳ Kế hoạch provider AI tunelo", "D:\\CONG VIEC\\hoandat-app", 12, "demo-running");
	const ended = add("bash", "D:\\CONG VIEC\\hoandat-app", 9);
	const gone = fake.sessions.get(ended);
	if (gone !== undefined) gone.exited = { code: 129, signal: 0 };
	if (!onMachinePage) return;
	(await find(() => document.querySelector<HTMLButtonElement>("[data-id=machine-terminals-refresh]:not(:disabled)"))).click();
	const list = await find(() => document.querySelector(".mx-terms-list"));
	list.closest(".mx-card")?.scrollIntoView({ block: "start" });
}

const SCENARIOS: Record<string, () => Promise<void>> = {
	// Knowledge's editor after a conflict: «So và gộp» side by side; signing out with unsent edits.
	"kb-merge": async () => {
		// The other copy loads first; the button waits for it.
		(await find(() => document.querySelector<HTMLButtonElement>(".kb-conflict .btn-primary:not(:disabled)"))).click();
		await find(() => document.querySelector(".kb-merge-theirs .kb-diff-added"));
	},
	"kb-signout": async () => {
		await find(() => document.querySelector(".kb-nav"));
		const host = await import("../../src/kb/kb-save-host.tsx");
		host.guardSignOut(f.selfId, () => undefined);
		await find(() => document.querySelector("dialog.modal .btn-danger"));
	},
	// Knowledge: a keyword search with its results, and «Lưu vào Knowledge» from a message's menu.
	"kb-search": async () => {
		await find(() => document.querySelector(".kb-search-form"));
		navigate(kbPaths.search("máy nước nóng"));
		await find(() => document.querySelector(".kb-hit"));
	},
	"kb-pdf": async () => {
		await click("button", "Xem PDF");
		await find(() => document.querySelector("iframe.kb-pdf-frame"));
	},
	"kb-shared-files": async () => {
		await openInfo();
		await click("aside.info .media-rows button", /^File/);
		await find(() => document.querySelector("aside.info .sm-row button[title='Lưu vào Knowledge']"));
	},
	"kb-save": async () => {
		await contextMenu(".msg", "Dashboard ổn định.");
		await click("[role=menuitem]", "Lưu vào Knowledge");
		await find(() => document.querySelector("dialog.modal .kb-save-item"));
	},
	// Settings › Kết nối ứng dụng: the conversation list is open (?bridge-list) or a bot is chosen with its history choice (?bridge-pick).
	"bridge-list": async () => {
		await click("button", "Hiện danh sách chat");
		await find(() => document.querySelector("[data-id=bridge-picker] [data-id=bridge-conversation]"));
	},
	"bridge-pick": async () => {
		await click("button", "Hiện danh sách chat");
		await find(() => document.querySelector("[data-id=bridge-picker] [data-id=bridge-conversation]"));
		for (const title of ["tg_cloudpanel_staging_bot", "Anh em đoàn kết"]) {
			const row = await find(() => [...document.querySelectorAll("[data-id=bridge-conversation]")].find((r) => r.textContent?.includes(title)));
			const box = row.querySelector("input[type=checkbox]");
			if (box instanceof HTMLElement) box.click();
		}
		await find(() => document.querySelector("[data-id=bridge-start]"));
	},
	// The composer's "/" picker of the demo session's commands and skills.
	slash: async () => {
		await find(() => document.querySelector(".mx-status .mx-mode"));
		typeInto(await find(() => document.querySelector<HTMLElement>(".mx-field[data-composer]")), "/");
		await find(() => document.querySelector(".mx-slash"));
	},
	// "Phiên mới" on the demo machine's page (?at=machine-sessions): opened in the session's folder, with the first message suggested.
	"new-session": async () => {
		await click(".mx-head button.btn-primary:not(:disabled)", /Phiên mới/);
		await find(() => document.querySelector(".mx-new .mx-crumbs"));
	},
	// Its "Phiên có sẵn trên máy" tab: the machine's Claude Code sessions by folder, one that may be open elsewhere.
	"new-session-existing": async () => {
		await click(".mx-head button.btn-primary:not(:disabled)", /Phiên mới/);
		await click(".mx-new-tabs button", /Phiên có sẵn/);
		await find(() => document.querySelector(".mx-local-row"));
	},
	// Files dragged over the session: the drop zone over all of it.
	"attach-drop": async () => {
		const chat = await find(() => document.querySelector<HTMLElement>(".mx-chat"));
		await find(() => document.querySelector(".mx-attach-btn"));
		const data = new DataTransfer();
		data.items.add(new File(["x"], "anh.png", { type: "image/png" }));
		chat.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: data }));
		await find(() => document.querySelector(".mx-drop"));
	},
	// The terminal's text as Claude Code prints it: Vietnamese with every tone (capitals with stacked marks), "đ",
	// dim lines and coloured status lines, to judge the font, the line height and the contrast.
	"terminal-sample": async () => {
		await find(() => document.querySelector(".tx-pane .xterm"));
		type Fake = { print(session: number, text: string): void; sessions: Map<number, unknown> };
		let fake: Fake | undefined;
		for (let i = 0; i < 200 && (fake === undefined || fake.sessions.size === 0); i++) {
			fake = (window as unknown as { __fakeTerminal?: Fake }).__fakeTerminal;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		if (fake === undefined) throw new Error("harness: no fake terminal");
		const session = [...fake.sessions.keys()][0] ?? 1;
		const e = "\x1b[";
		const lines = [
			`${e}1mClaude Code${e}0m · phiên trong chat-next`,
			"Tôi đã đổi tiêu đề xong. Bạn kiểm tra lại giúp mình nhé.",
			"a à ả ã á ạ ă ằ ẳ ẵ ắ ặ â ầ ẩ ẫ ấ ậ e è ẻ ẽ é ẹ ê ề ể ễ ế ệ i ì ỉ ĩ í ị",
			"o ò ỏ õ ó ọ ô ồ ổ ỗ ố ộ ơ ờ ở ỡ ớ ợ u ù ủ ũ ú ụ ư ừ ử ữ ứ ự y ỳ ỷ ỹ ý ỵ đ Đ",
			"Ể Ộ Ữ Ẫ Ặ Ẩ Ỡ Ợ Ừ Ỷ Ỹ ĐƯỜNG NGUYỄN TRÃI · Người ủng hộ · Ước mơ",
			"0O 1lI |  {}[]()<>  => != ===  ~/code/chat-next  main ✓",
			`${e}2mShell cwd was reset to /Users/dieuvy/code/chat-next${e}0m`,
			`${e}90m⎿  Đã đọc 12 tệp (ctrl+o để mở rộng)${e}0m`,
			`${e}32m✓ 42 test đạt${e}0m  ${e}33m⚠ 2 cảnh báo${e}0m  ${e}31m✗ 1 lỗi${e}0m  ${e}34mxanh dương${e}0m  ${e}35mtím${e}0m  ${e}36mlục lam${e}0m`,
			`${e}92m✓ sáng${e}0m ${e}93mvàng sáng${e}0m ${e}91mđỏ sáng${e}0m ${e}94mxanh sáng${e}0m ${e}95mtím sáng${e}0m ${e}96mlục lam sáng${e}0m ${e}37mtrắng${e}0m ${e}97mtrắng sáng${e}0m`,
			`${e}1;38;5;174m✻ Đang nghĩ…${e}0m ${e}2m(esc để dừng · 12 giây · ↓ 1,2k token)${e}0m`,
			`${e}2m? cho phím tắt${e}0m${" ".repeat(20)}${e}2mChế độ: tự sửa file (shift+tab để đổi)${e}0m`,
		];
		fake.print(session, `\r\n${lines.join("\r\n")}\r\n`);
		await new Promise((resolve) => setTimeout(resolve, 300));
	},
	// "Thêm dự án" on two machines: the folders of the first, then the second picked (its list dimmed until it answers).
	"pick-folder": async () => {
		const pick = await find(() => document.querySelector<HTMLElement>(".modal .mx-pick-folder"));
		pick.click();
		await find(() => document.querySelector(".modal .mx-pick-dirs button"));
	},
	"pick-folder-switch": async () => {
		const pick = await find(() => document.querySelector<HTMLElement>(".modal .mx-pick-folder"));
		pick.click();
		await find(() => document.querySelector(".modal .mx-pick-dirs button"));
		await click(".mx-host-seg button", /dattqh-cloud-1/);
	},
	// "Thêm dự án", "Chọn thư mục trên máy": the project and its first workspace from a folder.
	"add-project": async () => {
		await click("[data-id=add-project]", /Thêm dự án/);
		document.querySelector<HTMLElement>(".modal .mx-pick-folder")?.click();
		await find(() => document.querySelector(".modal .mx-add-project .mx-dirs button"));
	},
	// The session's menu with Lưu trữ and Xoá phiên.
	// The machine's browser waits for the user: the card above the composer.
	"takeover-card": async () => {
		await find(() => document.querySelector("[data-id=takeover-card]"));
	},
	// The live view of the machine's browser, opened from the card (a password field focused).
	"takeover-view": async () => {
		const open = await find(() => document.querySelector<HTMLButtonElement>("[data-id=takeover-card-open]"));
		open.click();
		await find(() => document.querySelector(".mx-browser-surface img"));
		await find(() => document.querySelector(".mx-browser-password"));
	},
	"passkey-card": async () => {
		await find(() => document.querySelector("[data-id=passkey-card]"));
	},
	// "Terminal đang chạy trên máy" on the machine's page: the fake machine runs a few sessions, then the list is asked again.
	"terminal-sessions": async () => {
		await seedTerminalSessions();
	},
	// The machine's shells under their workspace in the AI Agent column: seeded, then a page change makes the column ask again.
	"sidebar-shells": async () => {
		await seedTerminalSessions(false);
		navigate(paths.machine("1"));
		await find(() => document.querySelector(".mx-shell"));
	},
	// "Dừng N phiên chạy nền": the confirmation listing them.
	"terminal-stop-idle": async () => {
		await seedTerminalSessions();
		(await find(() => document.querySelector<HTMLButtonElement>("[data-id=machine-terminals-stop-idle]"))).click();
		await find(() => document.querySelector(".modal .btn-danger"));
	},
	"terminal-menu-stop": async () => {
		await find(() => document.querySelector(".tx-pane .xterm"));
		await seedTerminalSessions(false);
		(await find(() => document.querySelector<HTMLButtonElement>("[data-id=terminal-new]"))).click();
		(await find(() => document.querySelector<HTMLButtonElement>(".tx-new-row .tx-new-stop"))).click();
		await find(() => document.querySelector(".tx-new-stop[data-armed]"));
	},
	"thread-menu": async () => {
		await click(".mx-head button.icon-btn", "Tuỳ chọn phiên");
		await find(() => document.querySelector(".mx-head .mx-menu button.danger"));
	},
	// The delete confirmation: where the files go.
	"thread-delete": async () => {
		await click(".mx-head button.icon-btn", "Tuỳ chọn phiên");
		await click(".mx-head .mx-menu button", "Xoá phiên");
		await find(() => document.querySelector(".modal .btn-danger"));
	},
	// A sent message with an image (fetched back from the machine) and a file saved in the session's folder.
	"attach-history": async () => {
		const image = await find(() => document.querySelector(".mx-sent-img img"));
		image.closest(".mx-msg")?.scrollIntoView({ block: "center" });
	},
	// Two files dropped: an image (thumbnail) and a document, both uploaded; the composer ready to send.
	"attach-tray": async () => {
		await dropFiles([await pngFile("ban-thiet-ke.png"), new File([new Uint8Array(180_000)], "bao-cao-quy-3.pdf", { type: "application/pdf" })]);
		await find(() => (document.querySelectorAll(".mx-tray-item.ready").length === 2 ? document.querySelector(".mx-tray") : null));
	},
	// "Đã lưu trữ" at the column's foot, opened: the archived sessions under their heading, the same row leading back.
	"sidebar-archived": async () => {
		await click("[data-id=sidebar-archived]", /Phiên đã lưu trữ/);
		await find(() => document.querySelector(".mx-archived-head"));
	},
	// An image of the tray opened in its preview.
	"attach-preview": async () => {
		await dropFiles([await pngFile("ban-thiet-ke.png")]);
		await find(() => document.querySelector(".mx-tray-item.ready"));
		await click(".mx-tray-open", "Xem ban-thiet-ke.png");
		await find(() => document.querySelector(".mx-preview .mx-preview-img"));
	},
	// A skill typed at the start of the message, marked in the box.
	"slash-mark": async () => {
		const field = await find(() => document.querySelector<HTMLElement>("[data-composer][contenteditable=true]"));
		typeInto(field, "/ak-cook thêm nút làm mới");
		await find(() => field.querySelector(".plain-text-mark"));
	},
	// A large file uploading (the machine stops answering at about 40 %), next to an uploaded image.
	"attach-progress": async () => {
		await dropFiles([await pngFile("ban-thiet-ke.png"), new File([new Uint8Array(2_000_000)], "stall-du-lieu-mau.zip", { type: "application/zip" })]);
		await find(() => {
			const bar = document.querySelector(".mx-tray-bar");
			return bar !== null && Number(bar.getAttribute("aria-valuenow")) >= 30 ? bar : null;
		});
	},
	// The markdown answer (list, tasks, table, code block) scrolled into view.
	markdown: async () => {
		const table = await find(() => document.querySelector(".mx-agent.md .md-table"));
		table.scrollIntoView({ block: "center" });
	},
	// The account menu of the status bar: the machine's Claude profiles.
	"account-menu": async () => {
		await find(() => document.querySelector(".mx-status .mx-mode"));
		const button = await find(() => document.querySelector<HTMLButtonElement>(".mx-account button:not(:disabled)"));
		button.click();
		await find(() => document.querySelector(".mx-profiles"));
	},
	// The session's "Chi tiết" popover of the status bar.
	"status-details": async () => {
		await find(() => document.querySelector(".mx-status .mx-mode"));
		await click(".mx-details button", /Chi tiết/);
		await find(() => document.querySelector(".mx-pop"));
	},
	// The workspace panel (Alt+Shift+E): the Explorer with two folders open, git's marks, an ignored folder dimmed.
	"workspace-explorer": async () => {
		await openWorkspacePanel();
		await clickRow("apps");
		await clickRow("web");
		await clickRow("docs");
		await find(() => rowNamed("guide.md"));
	},
	// A file's read-only preview in the drawer over the session (markdown rendered).
	"workspace-preview": async () => {
		await openWorkspacePanel();
		await clickRow("README.md");
		await find(() => document.querySelector(".ws-viewer .mx-agent"));
	},
	// An entry's actions, from a right click (a sheet at the bottom on a phone).
	"workspace-entry-menu": async () => {
		await openWorkspacePanel();
		const row = await find(() => rowNamed("docs"));
		const box = row.getBoundingClientRect();
		row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 60, clientY: box.bottom }));
		await find(() => document.querySelector(".ws-entry-menu"));
	},
	// A file being edited with a save refused (it changed on the machine): both ways out, the row marked unsaved.
	"workspace-edit": async () => {
		await openWorkspacePanel();
		await clickRow("package.json");
		(await find(() => document.querySelector<HTMLElement>("[data-id=workspace-edit]"))).click();
		const box = await find(() => document.querySelector<HTMLTextAreaElement>("[data-id=workspace-editor]"));
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, box.value.replace("demo-app", "demo-app-2"));
		box.dispatchEvent(new Event("input", { bubbles: true }));
		(window as unknown as { __fakeWorkspace: { files: Map<string, { text: string }> } }).__fakeWorkspace.files.set("package.json", { text: "{}\n" });
		(await find(() => document.querySelector<HTMLElement>("[data-id=workspace-save]:not(:disabled)"))).click();
		await find(() => document.querySelector("[data-id=workspace-conflict]"));
	},
	// Deleting asks first and says where the file goes.
	"workspace-delete": async () => {
		await openWorkspacePanel();
		const row = await find(() => rowNamed("README.md"));
		row.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }));
		await find(() => document.querySelector("[data-id=workspace-delete]"));
	},
	// A file dragged over a folder: the folder marked, the row leaving dimmed, where it goes said below.
	"workspace-drag": async () => {
		await openWorkspacePanel();
		const row = await find(() => rowNamed("package.json"));
		const dataTransfer = new DataTransfer();
		row.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }));
		await find(() => document.querySelector(".ws-row.leaving"));
		(await find(() => rowNamed("docs"))).dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer }));
		await find(() => document.querySelector(".ws-drop-note"));
	},
	// A file just moved, with the way back.
	"workspace-moved": async () => {
		await openWorkspacePanel();
		const row = await find(() => rowNamed("package.json"));
		const dataTransfer = new DataTransfer();
		row.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }));
		await find(() => document.querySelector(".ws-row.leaving"));
		(await find(() => rowNamed("docs"))).dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
		await find(() => document.querySelector("[data-id=workspace-move-note] .btn"));
	},
	// An upload whose name is taken waits for the user's choice; another is refused as too large.
	"workspace-upload": async () => {
		await openWorkspacePanel();
		const input = await find(() => document.querySelector<HTMLInputElement>("[data-id=workspace-upload-input]"));
		const data = new DataTransfer();
		data.items.add(new File(["new"], "README.md"));
		data.items.add(new File([new Uint8Array(101 * 1024 * 1024)], "a-rather-long-name-of-a-video-recording-2026-12-26.mov"));
		input.files = data.files;
		input.dispatchEvent(new Event("change", { bubbles: true }));
		await find(() => document.querySelector(".ws-transfer.taken"));
	},
	// Source Control: branch with upstream, Create PR, the commit box, CHANGES by folder, committed on branch, commits.
	"workspace-scm": async () => {
		await openWorkspacePanel();
		await click(".ws-tab", /Quản lý mã nguồn/);
		await find(() => document.querySelector(".ws-commit-row"));
	},
	// The branch selector opened: the menu must stay inside the panel (and the window), whatever the branch names' length.
	"workspace-branch-menu": async () => {
		await openWorkspacePanel();
		await click(".ws-tab", /Quản lý mã nguồn/);
		(await find(() => document.querySelector<HTMLElement>("[data-id=workspace-branch]"))).click();
		await find(() => document.querySelector(".ws-branch-menu .ws-branch-name"));
	},
	// A changed file's diff in the drawer.
	"workspace-diff": async () => {
		await openWorkspacePanel();
		await click(".ws-tab", /Quản lý mã nguồn/);
		const file = await find(() => document.querySelector<HTMLElement>('.ws-change .ws-hit[title="package.json"]'));
		file.click();
		await find(() => document.querySelector(".ws-viewer .mx-diff"));
	},
	// "Stage All" with a secret file among the changes: the confirmation names it.
	"workspace-confirm": async () => {
		await openWorkspacePanel();
		await click(".ws-tab", /Quản lý mã nguồn/);
		await click(".ws-split .btn", /Stage tất cả/);
		await find(() => document.querySelector("[data-id=workspace-confirm]"));
	},
	// The end of a turn opened to its numbers.
	"turn-details": async () => {
		const summary = await find(() => document.querySelector<HTMLElement>(".mx-turn > summary"));
		summary.click();
		await find(() => document.querySelector(".mx-turn[open] dl"));
		summary.scrollIntoView({ block: "start" });
	},
	// "@" in the composer: the session folder's files.
	mention: async () => {
		await find(() => document.querySelector(".mx-status .mx-mode"));
		typeInto(await find(() => document.querySelector<HTMLElement>(".mx-field[data-composer]")), "xem @machines");
		await find(() => document.querySelector(".mx-slash .file"));
	},
	// The one-time URL after creating a webhook (#hook-created).
	"hook-created": async () => {
		await type("#root form input.input", "Uptime Kuma");
		await click("form button", "Tạo webhook");
		await find(() => document.querySelector("dialog .snippet"));
	},
	// Rotating the secret, then its one-time URL (#rotate).
	"hook-rotate": async () => {
		await click("button", "Xoay secret");
		await click("dialog button", "Xoay secret");
		await find(() => byName("dialog h2", /^URL mới của /));
	},
	// Editing a webhook's name, alert priority and silent sending (fields of #create-hook).
	"hook-edit": async () => {
		await click("button", "Sửa cài đặt");
		await find(() => byName("dialog h2", /^Sửa webhook /));
	},
	// The alert with fields, code blocks and buttons (#alert-message), scrolled to its top.
	"alert-message": async () => {
		const label = await find(() => byName(".messages .int-label", "Tích hợp: Giám sát máy chủ"));
		label.scrollIntoView({ block: "start" });
	},
	// A failed request opened with its body (#hook-stats).
	"dead-letter": async () => {
		const summary = await find(() => document.querySelector<HTMLElement>(".dead-list summary"));
		summary.click();
		summary.scrollIntoView({ block: "center" });
	},
	// Opens the info column where it starts closed (below 1100px).
	info: openInfo,
	context: async () => {
		await contextMenu(".messages .msg", "Dashboard ổn định.");
		await find(() => document.querySelector(".ctx-pop .menu"));
	},
	"new-chat": async () => {
		await click("button", "Tạo chat mới");
		await find(() => document.querySelector("dialog .quick"));
	},
	members: async () => {
		await openInfo();
		await click("aside.info button", /^Xem tất cả \d+ thành viên$/);
		await find(() => document.querySelector("dialog .member-list li"));
	},
	"remove-member": async () => {
		await openInfo();
		await click("aside.info button", /^Xem tất cả \d+ thành viên$/);
		await click("dialog button", "Thao tác với Minh");
		await click("[role=menuitem]", "Xoá khỏi nhóm");
		await find(() => byName("dialog h2", "Xoá Minh khỏi nhóm?"));
	},
	"owner-leave": async () => {
		await openInfo();
		await click("aside.info button", /Rời nhóm/);
		await find(() => byName("dialog h2", "Chưa thể rời nhóm"));
	},
	"owner-pick": async () => {
		await openInfo();
		await click("aside.info button", /Rời nhóm/);
		await click("dialog button", "Chọn phó nhóm");
		await click("[role=radio]", /Minh/);
	},
	"delete-group": async () => {
		await openInfo();
		await click("aside.info button", /Rời nhóm/);
		await click("dialog button", "Xoá nhóm");
		await find(() => document.querySelector("dialog .effects"));
	},
	"add-contact": async () => {
		await click("button", "Thêm vào danh bạ");
		await type("dialog input[type=search]", "@thuha");
		await find(() => byName("dialog button", "Thêm vào danh bạ"));
	},
	link: async () => {
		await click(".bubble a", "https://docs.example.com/postgres/upgrade");
		await find(() => document.querySelector("dialog .url-box"));
	},
	"link-mismatch": async () => {
		await click(".bubble a", "hoandat.com/khuyen-mai");
		await find(() => document.querySelector("dialog .url-box"));
	},
	"add-failed": async () => {
		await openInfo();
		await click("aside.info .quick-acts button", /Thêm thành viên/);
		await type("dialog input[type=search]", "hoang");
		await click("dialog [role=checkbox]", /Hoàng Nam/);
		await click("dialog button", "Thêm 1 người");
		await click("dialog button", "Gửi link mời cho 1 người");
		await find(() => document.querySelector("dialog .why"));
	},
	emoji: async () => {
		await click("button", "Emoji và nhãn dán");
		await type(".emoji-pop input", "cuoi");
		await find(() => document.querySelector(".emoji-pop .emoji-grid button"));
	},
	"emoji-all": async () => {
		await click("button", "Emoji và nhãn dán");
		await find(() => document.querySelector(".emoji-pop .emoji-grid button"));
	},
	stickers: async () => {
		await click("button", "Emoji và nhãn dán");
		await click(".expression-tabs [role=tab]", "Nhãn dán");
		await find(() => document.querySelector(".sticker-grid img"));
	},
	// Markdown shown as formatting in the message box, over several lines.
	"compose-formats": async () => {
		const box = await find(() => document.querySelector<HTMLElement>(".composer .plain-text-box[contenteditable=true]"));
		box.focus();
		const data = new DataTransfer();
		data.setData(
			"text/plain",
			"Chạy `pnpm test` **trước khi** __đẩy__, ~~bỏ qua~~ ||mã 482|| [tài liệu](https://docs.example.com)\n```sql\nselect id, owner\nfrom alerts;\n```\nrồi báo lại nhé",
		);
		box.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
		await find(() => box.querySelector("code[data-language=sql]"));
	},
	"emoji-reaction": async () => {
		await contextMenu(".messages .msg", "Dashboard ổn định.");
		await click(".react-picker button", "Chọn biểu cảm");
		await find(() => document.querySelector(".ctx-pop .emoji-pop"));
	},
	reply: async () => {
		await contextMenu(".messages .msg", "Dashboard ổn định.");
		await click("[role=menuitem]", "Trả lời");
		await find(() => document.querySelector(".compose-bar"));
	},
	// "Chuyển tiếp": a chat picked and a two-line comment typed in the dialog's message box.
	forward: async () => {
		await contextMenu(".messages .msg", "Dashboard ổn định.");
		await click("[role=menuitem]", "Chuyển tiếp");
		await click("dialog .pick", /Team Mobile/);
		const box = await find(() => document.querySelector<HTMLElement>("dialog .field .plain-text-box[contenteditable=true]"));
		typeInto(box, "Xem giúp mình");
		// Enter breaks the line in this box, as the keyboard would, once the editor has read the typed text.
		await find(() => (box.textContent === "Xem giúp mình" ? box : null));
		box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		typeInto(box, "dòng hai");
	},
	// Inline mode: "@bot query" typed in the composer, its results attached above it, the second one highlighted.
	"inline-bot": async () => {
		const box = await find(() => document.querySelector<HTMLElement>(".composer .plain-text-box[contenteditable=true]"));
		typeInto(box, "@lich_chieu_bot phim tối nay");
		await find(() => document.querySelector(".inline-results [role=option]"));
		box.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
	},
	edit: async () => {
		await contextMenu(".messages .msg.mine", "Mục 3 ổn");
		await click("[role=menuitem]", "Sửa");
		await find(() => document.querySelector(".compose-bar"));
	},
	"list-menu": async () => {
		await contextMenu(".chat-rows li", "Dự án Hải Đăng");
		await click("[role=menuitem]", "Tắt thông báo");
		await find(() => byName("[role=menu]", "Tắt thông báo trong"));
	},
	"list-menu-private": async () => {
		await contextMenu(".chat-rows li", "Quang Huy");
		await find(() => byName("[role=menuitem]", "Xoá chat"));
	},
	"delete-chat": async () => {
		await contextMenu(".chat-rows li", "Quang Huy");
		await click("[role=menuitem]", "Xoá chat");
		await find(() => byName("dialog h2", "Xoá chat với Quang Huy?"));
	},
	pin: async () => {
		await contextMenu(".messages .msg", "Dashboard ổn định.");
		await click("[role=menuitem]", "Ghim");
		await find(() => byName("dialog h2", "Ghim tin này?"));
	},
	recall: async () => {
		await contextMenu(".messages .msg.mine", "Mục 3 ổn");
		await click("[role=menuitem]", "Thu hồi");
		await find(() => byName("dialog h2", "Thu hồi tin nhắn?"));
	},
	"pinned-list": async () => {
		await click(".pinned button", "Tất cả tin ghim, 3 tin");
		await find(() => document.querySelector("dialog .pin-list li"));
	},
	"unpin-all": async () => {
		await click(".pinned button", "Tất cả tin ghim, 3 tin");
		await click("dialog button", "Bỏ ghim tất cả");
		await find(() => byName("dialog h2", "Bỏ ghim tất cả tin?"));
	},
	recalled: async () => {
		const placeholder = await find(() => document.querySelector<HTMLElement>(".messages .bubble.recalled"));
		// The list settles on the unread divider first; scroll once it has.
		await new Promise((resolve) => setTimeout(resolve, 600));
		placeholder.scrollIntoView({ block: "center" });
	},
	"reaction-chips": async () => {
		const chip = await find(() => byName(".messages .reaction", /^🔥 /));
		chip.scrollIntoView({ block: "center" });
	},
	reactors: async () => {
		const chip = await find(() => byName(".messages .reaction", "👍 3 người: bạn, Minh, Lan Anh"));
		const rect = chip.getBoundingClientRect();
		chip.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rect.left + 4, clientY: rect.top + 4 }));
		await find(() => document.querySelector("dialog .react-tabs"));
	},
	// Every message's hover actions shown at once, with the info column open: none may overflow the list.
	"hover-all": async () => {
		await openInfo();
		await showAllActions();
	},
	// The same with the info column closed (it covers the list below 1100px).
	"hover-bare": showAllActions,
	// Uploads in progress, one refused (#upload).
	upload: async () => {
		await find(() => byName("button", "Đính kèm"));
		const file = (name: string, size: number, type: string) => new File([new Uint8Array(size)], name, { type });
		addAttachments(design, 0, [file("bao-cao-van-hanh-q3.pdf", 18 * 64 * 1024, "application/pdf")]);
		await click("form button", "Gửi");
		addAttachments(design, 0, [new File([decode(pictures.PICTURE_2_FULL)], "man-dang-nhap.png", { type: "image/png" })]);
		await click("form button", "Gửi");
		addAttachments(design, 0, [file("demo-dang-nhap.mp4", 1000, "video/mp4")]);
		await click("form button", "Gửi");
		await find(() => document.querySelector(".messages .chip-on-media.err"));
		document.querySelector(".messages .up-bar")?.scrollIntoView({ block: "center" });
	},
	// The attach menu over the tray of picked files, one over the limit (#attach).
	attach: async () => {
		await find(() => byName("button", "Đính kèm"));
		addAttachments(design, 0, [
			new File([decode(pictures.PICTURE_0_FULL)], "dashboard.png", { type: "image/png" }),
			new File([new Uint8Array(1000)], "bao-cao-van-hanh-q3-ban-cuoi-cung-da-duyet.pdf", { type: "application/pdf" }),
			new File([new Uint8Array(0)], "trong.txt", { type: "text/plain" }),
		]);
		await click("button", "Đính kèm");
		await find(() => document.querySelector(".attach-menu"));
	},
	// The viewer on the album's second picture (#viewer).
	viewer: async () => {
		await click(".messages .album button", "Ảnh 2");
		await find(() => document.querySelector("dialog.viewer .v-frame img:not(.pic-thumb)"));
	},
	// Shared media in the info column (#shared-media).
	"shared-media": async () => {
		await openInfo();
		await click("aside.info .media-rows button", /Ảnh và video/);
		await find(() => document.querySelector("aside.info .grid3 .media-pic"));
	},
	"quick-actions": async () => {
		const message = await find(() => [...document.querySelectorAll<HTMLElement>(".messages .msg")].find((m) => m.textContent?.includes("Dashboard ổn định.")));
		message.classList.add("show-actions");
		message.querySelector<HTMLElement>(".msg-actions")?.style.setProperty("opacity", "1");
	},
	search: async () => {
		await type(".list-head input[type=search]", "van hanh");
		await find(() => document.querySelector(".sx-results .hit mark"));
	},
	// Device hits merged with the server's (search.html#global).
	"search-merged": async () => {
		await type(".list-head input[type=search]", "nang cap");
		await find(() => byName(".sx-status", /^Đã gộp kết quả từ server/));
	},
	// The date filter's calendar over the results (#filters).
	"search-filters": async () => {
		await type(".list-head input[type=search]", "nang cap");
		await find(() => byName(".sx-status", /^Đã gộp kết quả từ server/));
		await click(".sx-filters button", "Loại");
		await click(".sx-pop button", "File");
		await click(".sx-filters button", "Ngày");
		await click(".sx-pop button", "7 ngày");
		await find(() => document.querySelector(".sx-dates .cal button.edge"));
	},
	// Nothing found with a sender filter on (#empty-error, left).
	"search-empty": async () => {
		await type(".list-head input[type=search]", "hop dong bao tri");
		await click(".sx-filters button", "Người gửi");
		await click(".sx-pop .sx-sender-list button", /Lan Anh$/);
		await find(() => byName(".search-panel .empty button", "Bỏ lọc người gửi Lan Anh"));
	},
	// The server fails: device hits stay, with a retry (#empty-error, right).
	"search-error": async () => {
		await type(".list-head input[type=search]", "postgres");
		await find(() => document.querySelector(".search-panel .banner.error"));
	},
	// The in-chat bar on a hit (#in-chat).
	"search-in-chat": async () => {
		await click(".convo-head button", "Tìm trong chat");
		await type(".convo-head.insearch input[type=search]", "nang cap");
		await find(() => byName(".convo-head.insearch .counter", /^1\/\d/));
	},
	// Its sender picker (#in-chat, "Lọc theo người gửi").
	"search-in-chat-sender": async () => {
		await click(".convo-head button", "Tìm trong chat");
		await type(".convo-head.insearch input[type=search]", "nang cap");
		await click(".convo-head.insearch button", "Lọc theo người gửi");
		await find(() => document.querySelector(".convo > .sx-pop .sx-sender-list button"));
	},
	"new-group": async () => {
		await click("button", "Tạo chat mới");
		await click("dialog .quick button", "Tạo nhóm");
		await click("dialog [role=checkbox]", /Lan Anh/);
		await click("dialog [role=checkbox]", /Quang Huy/);
	},
	"group-with": async () => {
		await openInfo();
		await click("aside.info .quick-acts button", "Tạo nhóm");
		await find(() => document.querySelector("dialog .chip"));
	},
	"info-mute": async () => {
		await openInfo();
		await click("aside.info .quick-acts button", "Tắt thông báo");
		await find(() => byName("[role=menu]", "Tắt thông báo trong"));
	},
	"new-channel": async () => {
		await click("button", "Tạo chat mới");
		await click("dialog .quick button", "Tạo kênh");
		await find(() => byName("dialog h2", "Tạo kênh"));
	},
	"group-empty": async () => {
		await click("button", "Tạo chat mới");
		await click("dialog .quick button", "Tạo nhóm");
		await find(() => byName("dialog h2", "Tạo nhóm"));
		await type("dialog input[type=search]", "khongcoai");
		await find(() => document.querySelector("dialog .empty"));
	},
	profile: async () => {
		await openInfo();
		// The row's text starts with the avatar's initials.
		await find(() => byName("aside.info .member-row", /Lan Anh/));
		await click("aside.info .member-row", /Lan Anh/);
		await find(() => document.querySelector("dialog .contact-state"));
	},
};

// ------------------------------------------------------------- overflow audit

function describe(element: Element): string {
	const classes = [...element.classList].slice(0, 2).join(".");
	return `${element.tagName.toLowerCase()}${classes === "" ? "" : `.${classes}`}`;
}

/**
 * No horizontal scrolling anywhere: the document and every scroll container
 * must fit their content across. Each offender is a console error, which the
 * render check counts as an error.
 */
function auditOverflow(): void {
	const containers = [document.documentElement, ...document.body.querySelectorAll("*")].filter((element) => {
		if (element === document.documentElement) return true;
		const overflowX = getComputedStyle(element).overflowX;
		return overflowX === "auto" || overflowX === "scroll";
	});
	for (const element of containers) {
		// Code blocks, tables and diffs scroll sideways on purpose (data-scroll-x).
		if (element.hasAttribute("data-scroll-x")) continue;
		if (element.scrollWidth > element.clientWidth + 1) {
			console.error(`harness: horizontal overflow in ${describe(element)}: ${element.scrollWidth}px content in ${element.clientWidth}px`);
		}
	}
}

const scenario = params.get("open");
const run = scenario === null ? undefined : SCENARIOS[scenario];
if (scenario !== null && run === undefined) console.warn(`harness: unknown scenario ${scenario}`);
// Wait for the first screen, then click through; on failure the screenshot shows where it stopped.
void find(() => document.querySelector(".app, .app-frame, .shell, .welcome"))
	.then(run ?? (() => Promise.resolve()))
	.catch((err: unknown) => console.warn(String(err)))
	// Let late content (messages, member lists) render before the audit and the capture.
	.then(() => new Promise((resolve) => setTimeout(resolve, 800)))
	.then(auditOverflow)
	.finally(() => void fetch("/__release"));
