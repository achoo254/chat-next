// The tunelo browser on one device's link: takeovers and passkey notices go
// to the device unasked; its requests (open the browser, view a tab, input,
// give it back) go to the RemoteBrowser. Pictures and input pass through
// here end-to-end encrypted and are never logged. Input of one device is
// applied strictly in order, apart from its other requests.
import type { MessageInitShape } from "@bufbuild/protobuf";
import { BrowserDownloadState, BrowserMouseType, BrowserNavigateAction, type BrowserInput, type Frame, type FrameSchema, type MachineInfo } from "@achoo254/chat-proto/remote/remote";
import type { DownloadInfo, DownloadState } from "../remote-browser/browser-downloads.ts";
import { InputError, type InputAction, type MouseKind } from "../remote-browser/browser-input.ts";
import type { BrowserEvent, BrowserViewer, NavigateAction, RemoteBrowser, TakeoverInfo } from "../remote-browser/remote-browser.ts";

type Body = NonNullable<MessageInitShape<typeof FrameSchema>["body"]>;
export type BrowserFrame = Extract<Frame["body"], { case: "browserControl" | "browserView" | "browserInput" | "browserTakeoverEnd" | "browserClear" | "browserOpen" | "browserNavigate" | "browserCopy" | "browserFileKeep" | "browserDownloadRead" }>;

/** More than this unsent on the device's socket: pictures are skipped until it drains. */
const BUSY_BYTES = 512 * 1024;

const MOUSE: Partial<Record<BrowserMouseType, MouseKind>> = {
	[BrowserMouseType.MOVE]: "move",
	[BrowserMouseType.DOWN]: "down",
	[BrowserMouseType.UP]: "up",
	[BrowserMouseType.WHEEL]: "wheel",
};

/** A device's input as the browser takes it. */
export function inputAction(v: BrowserInput): InputAction {
	const a = v.action;
	switch (a.case) {
		case "mouse": {
			const m = a.value;
			const type = MOUSE[m.type];
			if (!type) throw new InputError("not a mouse action");
			return { kind: "mouse", mouse: { type, x: m.x, y: m.y, button: m.button, clickCount: m.clickCount, deltaX: m.deltaX, deltaY: m.deltaY, modifiers: m.modifiers } };
		}
		case "key":
			return { kind: "key", key: { key: a.value.key, code: a.value.code, text: a.value.text, modifiers: a.value.modifiers } };
		case "text":
			return { kind: "text", text: a.value };
		default:
			throw new InputError("no action");
	}
}

const NAVIGATE: Partial<Record<BrowserNavigateAction, NavigateAction>> = {
	[BrowserNavigateAction.GOTO]: "goto",
	[BrowserNavigateAction.BACK]: "back",
	[BrowserNavigateAction.FORWARD]: "forward",
	[BrowserNavigateAction.RELOAD]: "reload",
	[BrowserNavigateAction.NEW_TAB]: "new-tab",
	[BrowserNavigateAction.CLOSE_TAB]: "close-tab",
};

const DOWNLOAD_STATE: Record<DownloadState, BrowserDownloadState> = {
	"in-progress": BrowserDownloadState.IN_PROGRESS,
	done: BrowserDownloadState.DONE,
	failed: BrowserDownloadState.FAILED,
};

function downloadBody(d: DownloadInfo) {
	return { downloadId: d.id, name: d.name, totalBytes: BigInt(d.totalBytes), receivedBytes: BigInt(d.receivedBytes), state: DOWNLOAD_STATE[d.state], startedAt: BigInt(d.startedAt) };
}

export function takeoverBody(t: TakeoverInfo) {
	return { takeoverId: t.takeoverId, threadId: t.threadId, reason: t.reason, url: t.url, expiresAt: BigInt(t.expiresAt) };
}

export class BrowserLink {
	readonly viewer: BrowserViewer;
	private inputs: Promise<void> = Promise.resolve();

	constructor(
		private readonly browser: RemoteBrowser,
		private readonly send: (id: string, body: Body) => void,
		private readonly fail: (id: string, err: unknown) => void,
		buffered: () => number,
		private readonly device: () => string,
		private readonly machineInfo: () => Promise<MachineInfo>,
	) {
		this.viewer = {
			frame: (f) => this.send("", { case: "browserFrame", value: f }),
			state: (s) => this.send("", { case: "browserState", value: { ...s, downloads: s.downloads.map(downloadBody) } }),
			busy: () => buffered() > BUSY_BYTES,
		};
	}

	/** Takeovers open now, then every event; returns the unsubscribe. */
	subscribe(): () => void {
		const stop = this.browser.onEvent((event) => this.event(event));
		for (const t of this.browser.openTakeovers()) this.event({ type: "takeover", takeover: t });
		return stop;
	}

	private event(event: BrowserEvent): void {
		switch (event.type) {
			case "takeover":
				return this.send("", { case: "browserTakeover", value: takeoverBody(event.takeover) });
			case "ended":
				return this.send("", { case: "browserTakeoverEnded", value: { takeoverId: event.takeoverId } });
			case "passkey": {
				const n = event.notice;
				return this.send("", { case: "passkeyNotice", value: { origin: n.origin, create: n.create, threadId: n.threadId, at: BigInt(n.at) } });
			}
			default:
				return;
		}
	}

	/** A request of the device; answered by id (or an error by id). */
	handle(id: string, b: BrowserFrame): void {
		const ack = () => this.send(id, { case: "ack", value: {} });
		switch (b.case) {
			case "browserControl":
				void this.browser.startControl().then(
					(t) => this.send(id, { case: "browserTakeover", value: takeoverBody(t) }),
					(err: unknown) => this.fail(id, err),
				);
				return;
			case "browserOpen":
				void this.browser.openTab(b.value.url).then(
					(t) => this.send(id, { case: "browserTakeover", value: takeoverBody(t) }),
					(err: unknown) => this.fail(id, err),
				);
				return;
			case "browserNavigate": {
				const v = b.value;
				const action = NAVIGATE[v.action];
				if (!action) return this.fail(id, new InputError("not a navigation"));
				void this.browser.navigate(this.viewer, { takeoverId: v.takeoverId, targetId: v.targetId, action, url: v.url }).then(ack, (err: unknown) => this.fail(id, err));
				return;
			}
			case "browserView": {
				const v = b.value;
				void this.browser
					.view(this.viewer, { takeoverId: v.takeoverId, targetId: v.targetId, on: v.on, maxWidth: v.maxWidth, maxHeight: v.maxHeight })
					.then(ack, (err: unknown) => this.fail(id, err));
				return;
			}
			case "browserInput": {
				const v = b.value;
				// The chain never rejects: a failed input answers its own id and the next one still runs.
				this.inputs = this.inputs
					.then(() => this.browser.input(v.takeoverId, v.targetId, inputAction(v)))
					.then(ack, (err: unknown) => this.fail(id, err));
				return;
			}
			case "browserCopy":
				void this.browser.copySelection(b.value.takeoverId, b.value.targetId).then(
					(text) => this.send(id, { case: "browserCopied", value: { text } }),
					(err: unknown) => this.fail(id, err),
				);
				return;
			case "browserFileKeep":
				void this.browser.keepFile(b.value.takeoverId, b.value.targetId).then(
					(kept) => this.send(id, { case: "browserFileKept", value: { downloadId: kept.id, name: kept.name } }),
					(err: unknown) => this.fail(id, err),
				);
				return;
			case "browserDownloadRead": {
				const v = b.value;
				void this.browser.readDownload(v.downloadId, Number(v.offset), v.length).then(
					({ data, size }) => this.send(id, { case: "browserDownloadData", value: { downloadId: v.downloadId, offset: v.offset, data, size: BigInt(size) } }),
					(err: unknown) => this.fail(id, err),
				);
				return;
			}
			case "browserClear":
				void this.browser
					.clear(this.device())
					.then(() => this.machineInfo())
					.then(
						(value) => this.send(id, { case: "machineInfo", value }),
						(err: unknown) => this.fail(id, err),
					);
				return;
			case "browserTakeoverEnd":
				void this.browser.end(b.value.takeoverId, this.device()).then(ack, (err: unknown) => this.fail(id, err));
				return;
		}
	}

	/** The device's link closed: it views nothing any more. */
	close(): void {
		this.browser.detach(this.viewer);
	}
}
