// The service worker's Web Push handlers (src/sw/push-handlers.ts) on a fake
// worker scope: showing a push, opening its chat on click, and registering
// a renewed subscription.
import { describe, expect, it, vi } from "vitest";
import { OPEN_CHAT, OPEN_PATH, openChatId, openPath } from "../src/sw/push-messages.ts";
import {
	NOTIFICATION_ICON,
	REGISTER_PATH,
	parseMachinePayload,
	parsePayload,
	startPushHandlers,
	type NotificationEventLike,
	type PushEventLike,
	type PushScopeLike,
	type PushSubscriptionChangeEventLike,
	type PushWindowLike,
	type ShownOptions,
} from "../src/sw/push-handlers.ts";

const ORIGIN = "https://chat.example.test";

type Listener = (event: never) => void;

class FakeWindow implements PushWindowLike {
	focusedCalls = 0;
	messages: unknown[] = [];
	constructor(
		readonly url: string,
		readonly focused = false,
		readonly visibilityState: DocumentVisibilityState = "hidden",
	) {}
	focus() {
		this.focusedCalls++;
		return Promise.resolve(this);
	}
	postMessage(message: unknown) {
		this.messages.push(message);
	}
}

function scope(windows: FakeWindow[] = []) {
	const listeners = new Map<string, Listener>();
	const shown: { title: string; options: ShownOptions }[] = [];
	const opened: string[] = [];
	const subscribe = vi.fn(() =>
		Promise.resolve({
			endpoint: "https://fcm.googleapis.com/fcm/send/renewed",
			options: { applicationServerKey: new Uint8Array([4, 1]).buffer },
			getKey: (name: "p256dh" | "auth") => new Uint8Array(name === "p256dh" ? [1, 2, 3] : [9]).buffer,
		}),
	);
	const fake = {
		location: { origin: ORIGIN },
		registration: {
			showNotification: (title: string, options: ShownOptions) => {
				shown.push({ title, options });
				return Promise.resolve();
			},
			pushManager: { subscribe },
		},
		clients: {
			matchAll: () => Promise.resolve(windows),
			openWindow: (url: string) => {
				opened.push(url);
				return Promise.resolve(null);
			},
		},
		addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
	};
	const fetch = vi.fn((_input: string, _init: RequestInit) => Promise.resolve(new Response("{}", { status: 200 })));
	startPushHandlers(fake as unknown as PushScopeLike, { fetch, appName: "Chat", fallbackBody: "Bạn có tin nhắn mới" });
	/** Dispatches an event and waits for what it asked to wait for. */
	const fire = async (type: string, event: object): Promise<void> => {
		const pending: Promise<unknown>[] = [];
		const listener = listeners.get(type);
		if (listener === undefined) throw new Error(`no ${type} listener`);
		listener({ ...event, waitUntil: (p: Promise<unknown>) => pending.push(p) } as never);
		await Promise.all(pending);
	};
	return { shown, opened, fetch, subscribe, fire };
}

const payload = { chat_id: 12, title: "Lan Anh", body: "Chào", tag: "chat:12", url: "/c/12", silent: false, ts: 1_760_000_000_000 };
const pushOf = (data: unknown): Omit<PushEventLike, "waitUntil"> => ({ data: { json: () => data } });

describe("push", () => {
	it("shows one notification per chat with the payload", async () => {
		const sw = scope([new FakeWindow(`${ORIGIN}/c/3`, false, "hidden")]);
		await sw.fire("push", pushOf(payload));
		expect(sw.shown).toEqual([
			{
				title: "Lan Anh",
				options: { body: "Chào", tag: "chat:12", icon: NOTIFICATION_ICON, silent: false, renotify: true, timestamp: payload.ts, data: { chatId: 12 } },
			},
		]);
	});

	it("leaves the message to a focused window of the app", async () => {
		const sw = scope([new FakeWindow(`${ORIGIN}/`, true, "visible")]);
		await sw.fire("push", pushOf(payload));
		expect(sw.shown).toEqual([]);
		// A focused window of another origin does not count.
		const other = scope([new FakeWindow("https://elsewhere.test/", true, "visible")]);
		await other.fire("push", pushOf(payload));
		expect(other.shown).toHaveLength(1);
	});

	it("still says a message came when the payload cannot be read", async () => {
		const sw = scope();
		await sw.fire("push", { data: { json: () => JSON.parse("not json") as unknown } });
		await sw.fire("push", pushOf({ ...payload, tag: "chat:13" }));
		await sw.fire("push", { data: null });
		expect(sw.shown.map((n) => [n.title, n.options.body, n.options.tag])).toEqual([
			["Chat", "Bạn có tin nhắn mới", "push"],
			["Chat", "Bạn có tin nhắn mới", "push"],
			["Chat", "Bạn có tin nhắn mới", "push"],
		]);
	});

	it("reads only well-formed payloads", () => {
		expect(parsePayload(payload)).toEqual({ chatId: 12, title: "Lan Anh", body: "Chào", tag: "chat:12", silent: false, timestamp: payload.ts });
		expect(parsePayload({ ...payload, chat_id: 2 ** 53 })).toBeNull();
		expect(parsePayload({ ...payload, chat_id: -1 })).toBeNull();
		expect(parsePayload({ ...payload, title: 1 })).toBeNull();
		expect(parsePayload(null)).toBeNull();
	});

	it("shows a chat's 'needs an answer' push as that chat's notification, which opens the chat", () => {
		const inbox = { kind: "inbox", chat_id: 12, title: "Chat", body: "Cần trả lời: Nhóm thử", tag: "chat:12", url: "/c/12", silent: false, ts: 1000 };
		expect(parsePayload(inbox)).toEqual({ chatId: 12, title: "Chat", body: "Cần trả lời: Nhóm thử", tag: "chat:12", silent: false, timestamp: 1000 });
		expect(parseMachinePayload(inbox)).toBeNull();
	});
});

describe("notificationclick", () => {
	const click = (chatId: unknown): Omit<NotificationEventLike, "waitUntil"> & { closed: () => boolean } => {
		let closed = false;
		return {
			notification: {
				data: { chatId },
				close: () => {
					closed = true;
				},
			},
			closed: () => closed,
		};
	};

	it("focuses a window of the app and asks it to open the chat", async () => {
		const hidden = new FakeWindow(`${ORIGIN}/c/1`, false, "hidden");
		const visible = new FakeWindow(`${ORIGIN}/settings/profile`, false, "visible");
		const sw = scope([hidden, visible]);
		const event = click(12);
		await sw.fire("notificationclick", event);
		expect(event.closed()).toBe(true);
		expect(visible.focusedCalls).toBe(1);
		expect(visible.messages).toEqual([{ type: OPEN_CHAT, chatId: 12 }]);
		expect(openChatId(visible.messages[0])).toBe(12);
		expect(hidden.focusedCalls).toBe(0);
		expect(sw.opened).toEqual([]);
	});

	it("opens a window on the chat when none is open", async () => {
		const sw = scope([new FakeWindow("https://elsewhere.test/")]);
		await sw.fire("notificationclick", click(12));
		expect(sw.opened).toEqual(["/c/12"]);
		const bad = scope();
		await bad.fire("notificationclick", click("javascript:alert(1)"));
		expect(bad.opened).toEqual(["/"]);
	});
});

describe("machine pushes", () => {
	// server/internal/push Payload of kind "machine": no content, the machine's name and what it waits for.
	const machine = { kind: "machine", machine_id: 42, session_id: "t_1", title: "Chat", body: "Claude trên Mac mini cần bạn duyệt", tag: "machine:42", url: "/machines/42?session=t_1", silent: false, ts: 1_760_000_000_000 };
	const clickOf = (data: unknown): Omit<NotificationEventLike, "waitUntil"> => ({ notification: { data, close: () => undefined } });

	it("shows one notification per machine that opens its waiting session", async () => {
		const sw = scope();
		await sw.fire("push", pushOf(machine));
		expect(sw.shown).toEqual([
			{
				title: "Chat",
				options: {
					body: machine.body,
					tag: "machine:42",
					icon: NOTIFICATION_ICON,
					silent: false,
					renotify: true,
					timestamp: machine.ts,
					data: { chatId: 0, path: "/ai/42/s/t_1" },
				},
			},
		]);
	});

	it("reads only well-formed machine payloads", () => {
		expect(parseMachinePayload(machine)?.path).toBe("/ai/42/s/t_1");
		expect(parseMachinePayload({ ...machine, session_id: "" })?.path).toBe("/ai/42");
		expect(parseMachinePayload({ ...machine, session_id: "../../x" })?.path).toBe("/ai/42");
		expect(parseMachinePayload({ ...machine, tag: "machine:43" })).toBeNull();
		// The per-machine "new device paired" push is gone: devices belong to the account now.
		expect(parseMachinePayload({ ...machine, tag: "machine-paired:42" })).toBeNull();
		expect(parseMachinePayload({ ...machine, machine_id: 0 })).toBeNull();
		expect(parseMachinePayload(payload)).toBeNull();
		// A machine payload is not a message: the chat parser leaves it alone.
		expect(parsePayload(machine)).toBeNull();
	});

	it("shows a usage hint apart, one per machine, that opens the machine's usage screen", async () => {
		const hint = { ...machine, session_id: "", body: "Có gợi ý dùng AI tiết kiệm hơn cho một phiên trên Mac mini", tag: "machine-usage:42" };
		const sw = scope();
		await sw.fire("push", pushOf(hint));
		expect(sw.shown).toEqual([
			{
				title: "Chat",
				options: {
					body: hint.body,
					tag: "machine-usage:42",
					icon: NOTIFICATION_ICON,
					silent: false,
					renotify: true,
					timestamp: hint.ts,
					data: { chatId: 0, path: "/ai/42/usage" },
				},
			},
		]);
		// Never a thread, even when a session id rides along; another machine's tag is refused.
		expect(parseMachinePayload({ ...hint, session_id: "t_1" })?.path).toBe("/ai/42/usage");
		expect(parseMachinePayload({ ...hint, tag: "machine-usage:43" })).toBeNull();
		const open = new FakeWindow(`${ORIGIN}/c/1`, false, "visible");
		const clicked = scope([open]);
		await clicked.fire("notificationclick", clickOf({ chatId: 0, path: "/ai/42/usage" }));
		expect(open.messages).toEqual([{ type: OPEN_PATH, path: "/ai/42/usage" }]);
		expect(openPath({ type: OPEN_PATH, path: "/ai/42/usage/x" })).toBeNull();
	});

	it("shows a machine key change apart, one per pair of machines, that opens the machine", async () => {
		const changed = { ...machine, session_id: "", body: "Mac mini không kết nối tới PC vì khoá máy đã đổi.", tag: "machine-key:42-43" };
		const sw = scope();
		await sw.fire("push", pushOf(changed));
		expect(sw.shown).toEqual([
			{
				title: "Chat",
				options: {
					body: changed.body,
					tag: "machine-key:42-43",
					icon: NOTIFICATION_ICON,
					silent: false,
					renotify: true,
					timestamp: changed.ts,
					data: { chatId: 0, path: "/ai/42" },
				},
			},
		]);
		// Never a thread; another machine's tag, or a peer that is not an id, is refused.
		expect(parseMachinePayload({ ...changed, session_id: "t_1" })?.path).toBe("/ai/42");
		expect(parseMachinePayload({ ...changed, tag: "machine-key:43-42" })).toBeNull();
		expect(parseMachinePayload({ ...changed, tag: "machine-key:42-x" })).toBeNull();
		expect(parseMachinePayload({ ...changed, tag: "machine-key:42-" })).toBeNull();
		// Another machine opening SSH into it is shown the same way.
		expect(parseMachinePayload({ ...changed, tag: "machine-ssh:42-43" })?.path).toBe("/ai/42");
		expect(parseMachinePayload({ ...changed, tag: "machine-ssh:43-42" })).toBeNull();
		expect(parseMachinePayload({ ...changed, tag: "machine-sshx:42-43" })).toBeNull();
	});

	it("shows a metric board's alert apart, one per board, with no number, that opens the board", async () => {
		const alert = {
			kind: "metric_alert",
			title: "Chat",
			body: "Bảng số liệu: một chỉ số biến động mạnh",
			tag: "metric-alert:7",
			silent: false,
			ts: 1_800_000_000_000,
		};
		const sw = scope();
		await sw.fire("push", pushOf(alert));
		expect(sw.shown).toEqual([
			{
				title: "Chat",
				options: {
					body: alert.body,
					tag: "metric-alert:7",
					icon: NOTIFICATION_ICON,
					silent: false,
					renotify: true,
					timestamp: alert.ts,
					data: { chatId: 0, path: "/metrics/7" },
				},
			},
		]);
		expect(parseMachinePayload({ ...alert, tag: "metric-alert:x" })).toBeNull();
		expect(parseMachinePayload({ ...alert, tag: "machine:7" })).toBeNull();
		const closed = scope();
		await closed.fire("notificationclick", clickOf({ chatId: 0, path: "/metrics/7" }));
		expect(closed.opened).toEqual(["/metrics/7"]);
		const open = new FakeWindow(`${ORIGIN}/c/1`, false, "visible");
		const clicked = scope([open]);
		await clicked.fire("notificationclick", clickOf({ chatId: 0, path: "/metrics/7" }));
		expect(open.messages).toEqual([{ type: OPEN_PATH, path: "/metrics/7" }]);
		expect(openPath({ type: OPEN_PATH, path: "/metrics/7/x" })).toBeNull();
	});

	it("no longer reads a hot security news push, nor opens the old security news page", () => {
		expect(parseMachinePayload({ kind: "intel_hot", title: "Chat", body: "Có tin an ninh cần xem", tag: "intel-hot", ts: 1_800_000_000_000 })).toBeNull();
		expect(openPath({ type: OPEN_PATH, path: "/kb/intel" })).toBeNull();
	});

	it("shows a new device of the account apart, one per device, that opens the account's devices", async () => {
		const added = {
			kind: "account_device_added",
			title: "Chat",
			body: "Tài khoản của bạn vừa thêm thiết bị mới: Chrome · Windows (web).",
			tag: "account-device:17",
			url: "/machines",
			silent: false,
			ts: 1_800_000_000_000,
		};
		const sw = scope();
		await sw.fire("push", pushOf(added));
		expect(sw.shown).toEqual([
			{
				title: "Chat",
				options: {
					body: added.body,
					tag: "account-device:17",
					icon: NOTIFICATION_ICON,
					silent: false,
					renotify: true,
					timestamp: added.ts,
					data: { chatId: 0, path: "/ai/machines" },
				},
			},
		]);
		// Only its own tag shape; a machine id riding along changes nothing.
		expect(parseMachinePayload({ ...added, tag: "account-device:x" })).toBeNull();
		expect(parseMachinePayload({ ...added, tag: "machine:17" })).toBeNull();
		expect(parseMachinePayload({ ...added, machine_id: 42 })?.path).toBe("/ai/machines");
		const open = new FakeWindow(`${ORIGIN}/c/1`, false, "visible");
		const clicked = scope([open]);
		await clicked.fire("notificationclick", clickOf({ chatId: 0, path: "/ai/machines" }));
		expect(open.messages).toEqual([{ type: OPEN_PATH, path: "/ai/machines" }]);
		expect(openPath({ type: OPEN_PATH, path: "/ai/machines/x" })).toBeNull();
	});

	it("asks an open window to open the session, or opens one on it", async () => {
		const open = new FakeWindow(`${ORIGIN}/c/1`, false, "visible");
		const sw = scope([open]);
		await sw.fire("notificationclick", clickOf({ chatId: 0, path: "/ai/42/s/t_1" }));
		expect(open.messages).toEqual([{ type: OPEN_PATH, path: "/ai/42/s/t_1" }]);
		expect(openPath(open.messages[0])).toBe("/ai/42/s/t_1");
		const none = scope();
		await none.fire("notificationclick", clickOf({ chatId: 0, path: "/ai/42" }));
		expect(none.opened).toEqual(["/ai/42"]);
		// Only machine paths: anything else opens the app's home.
		const bad = scope();
		await bad.fire("notificationclick", clickOf({ chatId: 0, path: "https://evil.test/" }));
		expect(bad.opened).toEqual(["/"]);
		expect(openPath({ type: OPEN_PATH, path: "/settings" })).toBeNull();
	});
});

describe("pushsubscriptionchange", () => {
	it("subscribes again with the old key and registers the new subscription for the session", async () => {
		const sw = scope();
		const key = new Uint8Array([4, 1]).buffer;
		const event: Omit<PushSubscriptionChangeEventLike, "waitUntil"> = {
			oldSubscription: { endpoint: "https://fcm.googleapis.com/fcm/send/old", options: { applicationServerKey: key }, getKey: () => null },
			newSubscription: null,
		};
		await sw.fire("pushsubscriptionchange", event);
		expect(sw.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: key });
		expect(sw.fetch).toHaveBeenCalledOnce();
		const [path, init] = sw.fetch.mock.calls[0] ?? [];
		expect(path).toBe(REGISTER_PATH);
		expect(init?.credentials).toBe("same-origin");
		expect(JSON.parse(String(init?.body))).toEqual({ endpoint: "https://fcm.googleapis.com/fcm/send/renewed", p256dh: "AQID", auth: "CQ==" });
	});

	it("does nothing without the old key", async () => {
		const sw = scope();
		await sw.fire("pushsubscriptionchange", { oldSubscription: null });
		expect(sw.fetch).not.toHaveBeenCalled();
	});
});
