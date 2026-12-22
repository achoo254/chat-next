import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { toBinary } from "@bufbuild/protobuf";
import { BrowserDownloadState, BrowserMouseType, BrowserNavigateAction, ErrorReason, type Frame, FrameSchema } from "@achoo254/chat-proto/remote/remote";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/config.ts";
import { McpHost } from "../src/mcp/mcp-host.ts";
import { asksOnDeviceHook, browserNoticeHook } from "../src/providers/claude/index.ts";
import { InputError, inputCommands } from "../src/remote-browser/browser-input.ts";
import { browserArgs, findBrowser } from "../src/remote-browser/browser-profile.ts";
import { PASSKEY_BINDING, PASSKEY_SCRIPT } from "../src/remote-browser/passkey-watch.ts";
import { type BrowserSession, RemoteBrowser, checkBrowserUrl } from "../src/remote-browser/remote-browser.ts";
import { AuditLog } from "../src/safety/audit-log.ts";
import { fakeProvider } from "./fake-provider.ts";
import { makeCore, tempDir } from "./harness.ts";
import { type DeviceLink, pairedDevice } from "./support/device-link.ts";
import { FakeChrome, PICTURE } from "./support/fake-chrome.ts";

const session: BrowserSession = { key: "ticket-a", threadId: "thread-a" };
const TYPED = "correct-horse-battery-staple";

async function until(check: () => boolean, ms = 2_000): Promise<void> {
	for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) if (check()) return;
	throw new Error("timed out");
}

let chrome: FakeChrome;
let dir: string;
let logs: string[];

const PDF_ASSETS = { lib: new TextEncoder().encode("export const lib = 1;"), worker: new TextEncoder().encode("export const worker = 1;") };

function makeBrowser(opts: { idleMs?: number } = {}) {
	const audit = new AuditLog(join(dir, "audit.jsonl"));
	const browser = new RemoteBrowser({ configDir: dir, audit, launcher: chrome.launcher, log: (l) => logs.push(l), pdfAssets: async () => PDF_ASSETS, ...opts });
	return { browser, audit };
}

async function device(browser: RemoteBrowser): Promise<DeviceLink> {
	const { core } = makeCore([fakeProvider()]);
	const link = await pairedDevice({ core, config: new ConfigStore(dir), audit: new AuditLog(join(dir, "audit.jsonl")), browser });
	await link.request("ping", { case: "ping", value: {} });
	return link;
}

const of = <K extends NonNullable<Frame["body"]["case"]>>(link: DeviceLink, kind: K) => link.received.filter((f) => f.body.case === kind);

beforeEach(async () => {
	chrome = new FakeChrome();
	await chrome.start();
	dir = tempDir("browser-");
	logs = [];
});
afterEach(() => chrome.stop());

describe("the profile browser", () => {
	it("runs in its own profile on a loopback debugging port, without the macOS keychain", () => {
		const args = browserArgs("/x/browser-profile", false, "darwin");
		expect(args).toContain("--user-data-dir=/x/browser-profile");
		expect(args).toContain("--remote-debugging-port=0");
		expect(args).toContain("--use-mock-keychain");
		expect(args.some((a) => a.startsWith("--headless"))).toBe(false);
		expect(browserArgs("/x", true, "linux")).toEqual(expect.arrayContaining(["--headless=new", "--password-store=basic"]));
	});

	it("uses TUNELO_BROWSER when set, else the first browser installed", () => {
		expect(findBrowser({ TUNELO_BROWSER: "/opt/chrome" }, (p) => p === "/opt/chrome")).toBe("/opt/chrome");
		expect(findBrowser({ TUNELO_BROWSER: "/opt/missing" }, (p) => p !== "/opt/missing")).toBeUndefined();
		expect(findBrowser({}, () => false)).toBeUndefined();
	});

	it("open_browser starts it once, watches every tab for passkeys and opens the page", async () => {
		const { browser } = makeBrowser();
		const opened = await browser.open(session, "https://github.com/login");
		expect(opened.cdp_url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
		expect(opened.tab.url).toBe("https://github.com/login");
		expect(opened.tabs).toBe(2);
		await browser.open(session);
		expect(chrome.launched).toBe(1);
		await until(() => chrome.called("Runtime.enable").length === 2);
		expect(chrome.called("Runtime.addBinding").every((c) => c.params.name === PASSKEY_BINDING)).toBe(true);
		expect(chrome.called("Page.addScriptToEvaluateOnNewDocument")[0]?.params).toMatchObject({ source: PASSKEY_SCRIPT, runImmediately: true });
		expect(browser.running()).toBe(true);
		// tunelo stopping closes the browser with every process of it.
		await browser.close();
		expect(chrome.stopped).toBe(1);
	});

	it("opens only http and https pages", async () => {
		const { browser } = makeBrowser();
		await expect(browser.open(session, "file:///etc/passwd")).rejects.toThrow(/http and https/);
		expect(() => checkBrowserUrl("javascript:alert(1)")).toThrow();
		expect(chrome.launched).toBe(0);
	});
});

describe("taking over the browser from a device", () => {
	it("streams the tab only while a device views it, and stops when it stops or leaves", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		const waiting = browser.requestTakeover(session, { reason: "Sign in to GitHub", url: "https://github.com/login" });
		await until(() => of(link, "browserTakeover").length === 1);
		const t = of(link, "browserTakeover")[0];
		if (t?.body.case !== "browserTakeover") throw new Error("no takeover");
		expect(t.body.value).toMatchObject({ threadId: "thread-a", reason: "Sign in to GitHub", url: "https://github.com/login" });
		const takeoverId = t.body.value.takeoverId;
		expect(browser.waitingIn("thread-a")).toBe(1);
		// Nobody views it yet: no screencast.
		expect(chrome.called("Page.startScreencast")).toHaveLength(0);

		expect((await link.request("v1", { case: "browserView", value: { takeoverId, targetId: "", on: true, maxWidth: 800, maxHeight: 600 } })).body.case).toBe("ack");
		expect(chrome.called("Page.startScreencast")[0]?.params).toMatchObject({ format: "jpeg", maxWidth: 800, maxHeight: 600 });
		await until(() => of(link, "browserFrame").length === 1 && of(link, "browserState").length >= 1);
		const frame = of(link, "browserFrame")[0];
		expect(frame?.body.case === "browserFrame" && Buffer.from(frame.body.value.jpeg).equals(PICTURE)).toBe(true);
		expect(frame?.body.case === "browserFrame" && [frame.body.value.pageWidth, frame.body.value.pageHeight]).toEqual([1200, 800]);
		const state = of(link, "browserState").at(-1);
		expect(state?.body.case === "browserState" && state.body.value.tabs.map((x) => x.url)).toContain("https://github.com/login");
		// The picture is acknowledged after a moment, so the browser sends the next one.
		await until(() => chrome.called("Page.screencastFrameAck").length === 1);

		await link.request("v2", { case: "browserView", value: { takeoverId, targetId: "", on: false, maxWidth: 0, maxHeight: 0 } });
		await until(() => chrome.called("Page.stopScreencast").length === 1);

		await link.request("v3", { case: "browserView", value: { takeoverId, targetId: "", on: true, maxWidth: 0, maxHeight: 0 } });
		expect(chrome.called("Page.startScreencast")).toHaveLength(2);
		link.close();
		await until(() => chrome.called("Page.stopScreencast").length === 2);

		browser.endSession(session.key);
		await expect(waiting).rejects.toThrow(/session ended/);
	});

	it("takes input only while the takeover is open, and gives Claude the page, not a picture", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		const click = (id: string, takeoverId: string) =>
			link.request(id, { case: "browserInput", value: { takeoverId, targetId: "", action: { case: "mouse", value: { type: BrowserMouseType.DOWN, x: 10, y: 20, button: 0, clickCount: 1, deltaX: 0, deltaY: 0, modifiers: 0 } } } });

		const before = await click("i0", "no-such-takeover");
		expect(before.body.case === "error" && before.body.value.reason).toBe(ErrorReason.TAKEOVER_GONE);
		expect(chrome.called("Input.dispatchMouseEvent")).toHaveLength(0);

		const waiting = browser.requestTakeover(session, { reason: "Pass the captcha", url: "https://example.org/" });
		await until(() => of(link, "browserTakeover").length === 1);
		const t = of(link, "browserTakeover")[0];
		const takeoverId = t?.body.case === "browserTakeover" ? t.body.value.takeoverId : "";
		expect((await click("i1", takeoverId)).body.case).toBe("ack");
		expect(chrome.called("Input.dispatchMouseEvent")[0]?.params).toMatchObject({ type: "mousePressed", x: 10, y: 20, button: "left", clickCount: 1 });

		expect((await link.request("e1", { case: "browserTakeoverEnd", value: { takeoverId } })).body.case).toBe("ack");
		const result = await waiting;
		expect(result).toEqual({ returned: true, url: "https://example.org/", title: "", tabs: 2 });
		await until(() => of(link, "browserTakeoverEnded").length === 1);
		expect(browser.waitingIn("thread-a")).toBe(0);

		const after = await click("i2", takeoverId);
		expect(after.body.case === "error" && after.body.value.reason).toBe(ErrorReason.TAKEOVER_GONE);
		expect(chrome.called("Input.dispatchMouseEvent")).toHaveLength(1);
		expect(readFileSync(join(dir, "audit.jsonl"), "utf8")).toContain('"action":"browser_control","path":"https://example.org","detail":"ai"');
	});

	it("never logs what the user types, in a password field or anywhere", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		const waiting = browser.requestTakeover(session, { reason: "Sign in", url: "https://bank.example/login" });
		await until(() => of(link, "browserTakeover").length === 1);
		const t = of(link, "browserTakeover")[0];
		const takeoverId = t?.body.case === "browserTakeover" ? t.body.value.takeoverId : "";
		await link.request("v", { case: "browserView", value: { takeoverId, targetId: "", on: true, maxWidth: 0, maxHeight: 0 } });

		chrome.passwordFocused = true;
		await link.request("c", { case: "browserInput", value: { takeoverId, targetId: "", action: { case: "mouse", value: { type: BrowserMouseType.UP, x: 5, y: 5, button: 0, clickCount: 1, deltaX: 0, deltaY: 0, modifiers: 0 } } } });
		// The device learns the field is a password field (its keyboard should not learn it).
		await until(() => of(link, "browserState").some((f) => f.body.case === "browserState" && f.body.value.passwordFocused));
		await link.request("t", { case: "browserInput", value: { takeoverId, targetId: "", action: { case: "text", value: TYPED } } });
		for (const ch of "pw!") await link.request(`k${ch}`, { case: "browserInput", value: { takeoverId, targetId: "", action: { case: "key", value: { key: ch, code: "", text: ch, modifiers: 0 } } } });
		expect(chrome.called("Input.insertText")[0]?.params).toEqual({ text: TYPED });
		expect(chrome.called("Input.dispatchKeyEvent")).toHaveLength(6);

		await link.request("e", { case: "browserTakeoverEnd", value: { takeoverId } });
		const result = JSON.stringify(await waiting);
		expect(result).not.toContain(TYPED);
		expect(logs.join("\n")).not.toContain(TYPED);
		expect(logs.join("\n")).not.toContain("pw!");
		expect(readFileSync(join(dir, "audit.jsonl"), "utf8")).not.toContain(TYPED);
		// No frame back to the device carries it either.
		const sent = link.received.map((f) => Buffer.from(toBinary(FrameSchema, f)).toString("latin1")).join("\n");
		expect(sent).not.toContain(TYPED);
	});

	it("ends by itself when nobody acts, and Claude is told", async () => {
		const { browser } = makeBrowser({ idleMs: 150 });
		const link = await device(browser);
		const waiting = browser.requestTakeover(session, { reason: "Sign in" });
		await expect(waiting).rejects.toThrow(/nobody acted on the browser/);
		await until(() => of(link, "browserTakeoverEnded").length === 1);
		expect(browser.openTakeovers()).toEqual([]);
	});

	it("each input moves the expiry on", async () => {
		const { browser } = makeBrowser({ idleMs: 300 });
		const link = await device(browser);
		let settled = false;
		const waiting = browser.requestTakeover(session, { reason: "Sign in" });
		waiting.catch(() => undefined).finally(() => (settled = true));
		await until(() => of(link, "browserTakeover").length === 1);
		const t = of(link, "browserTakeover")[0];
		const takeoverId = t?.body.case === "browserTakeover" ? t.body.value.takeoverId : "";
		for (let i = 0; i < 4; i++) {
			await new Promise((r) => setTimeout(r, 150));
			await link.request(`k${i}`, { case: "browserInput", value: { takeoverId, targetId: "", action: { case: "key", value: { key: "a", code: "KeyA", text: "a", modifiers: 0 } } } });
		}
		expect(settled).toBe(false);
		await expect(waiting).rejects.toThrow(/nobody acted/);
	});

	it("a device opens the running browser itself; not when it is not running", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		const refused = await link.request("c0", { case: "browserControl", value: {} });
		expect(refused.body.case === "error" && refused.body.value.reason).toBe(ErrorReason.BROWSER_NOT_RUNNING);
		await browser.open(session);
		const opened = await link.request("c1", { case: "browserControl", value: {} });
		expect(opened.body.case === "browserTakeover" && opened.body.value.threadId).toBe("");
		const again = await link.request("c2", { case: "browserControl", value: {} });
		expect(again.body.case === "browserTakeover" && opened.body.case === "browserTakeover" && again.body.value.takeoverId).toBe(
			opened.body.case === "browserTakeover" ? opened.body.value.takeoverId : "",
		);
		// It holds no session: nothing waits on it.
		expect(browser.waitingIn("")).toBe(0);
	});

	it("a takeover still open reaches a device that connects later; a closed browser ends it", async () => {
		const { browser } = makeBrowser();
		const waiting = browser.requestTakeover(session, { reason: "Sign in" });
		await until(() => browser.openTakeovers().length === 1);
		const late = await device(browser);
		expect(of(late, "browserTakeover")).toHaveLength(1);
		chrome.quit();
		await expect(waiting).rejects.toThrow(/browser was closed/);
		expect(browser.running()).toBe(false);
	});
});

describe("copying and downloads", () => {
	const takeoverIdOf = (frame: Frame) => (frame.body.case === "browserTakeover" ? frame.body.value.takeoverId : "");

	it("gives a device the selected text of the tab, only while the takeover is open", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		const takeoverId = takeoverIdOf(await link.request("o1", { case: "browserOpen", value: { url: "https://example.com/" } }));
		chrome.selection = "Xin chào thế giới";
		const copied = await link.request("c1", { case: "browserCopy", value: { takeoverId, targetId: "" } });
		expect(copied.body.case === "browserCopied" && copied.body.value.text).toBe("Xin chào thế giới");
		const script = chrome.called("Runtime.evaluate").find((c) => String(c.params.expression).includes("getSelection"));
		// A password field's text is never copied.
		expect(String(script?.params.expression)).not.toMatch(/password/);
		expect(logs.join("\n")).not.toContain("Xin chào");

		await link.request("e1", { case: "browserTakeoverEnd", value: { takeoverId } });
		const refused = await link.request("c2", { case: "browserCopy", value: { takeoverId, targetId: "" } });
		expect(refused.body.case === "error" && refused.body.value.reason).toBe(ErrorReason.TAKEOVER_GONE);
	});

	it("keeps the browser's downloads in its own folder for a device to read in pieces", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		const takeoverId = takeoverIdOf(await link.request("o1", { case: "browserOpen", value: { url: "https://example.com/" } }));
		await link.request("v1", { case: "browserView", value: { takeoverId, targetId: "", on: true, maxWidth: 0, maxHeight: 0 } });
		const behavior = chrome.called("Browser.setDownloadBehavior").at(-1)?.params;
		expect(behavior).toMatchObject({ behavior: "allowAndName", downloadPath: join(dir, "browser-downloads"), eventsEnabled: true });

		const bytes = Buffer.alloc(700 * 1024, 7);
		chrome.download("g-1", "bao-cao.pdf", bytes);
		chrome.download("g-2", "huy.zip", Buffer.from("x"), "canceled");
		const listed = () => {
			const state = of(link, "browserState").at(-1);
			return state?.body.case === "browserState" ? state.body.value.downloads : [];
		};
		await until(() => listed().length === 2 && listed()[1]?.state === BrowserDownloadState.DONE);
		expect(listed().map((d) => [d.name, d.state])).toEqual([
			["huy.zip", BrowserDownloadState.FAILED],
			["bao-cao.pdf", BrowserDownloadState.DONE],
		]);

		const first = await link.request("r1", { case: "browserDownloadRead", value: { downloadId: "g-1", offset: 0n, length: 4 << 20 } });
		if (first.body.case !== "browserDownloadData") throw new Error("no data");
		expect(first.body.value.data.byteLength).toBe(512 * 1024);
		expect(first.body.value.size).toBe(BigInt(bytes.length));
		const rest = await link.request("r2", { case: "browserDownloadRead", value: { downloadId: "g-1", offset: 512n * 1024n, length: 512 * 1024 } });
		if (rest.body.case !== "browserDownloadData") throw new Error("no data");
		expect(Buffer.concat([first.body.value.data, rest.body.value.data]).equals(bytes)).toBe(true);

		for (const downloadId of ["g-2", "../audit.jsonl", "nope"]) {
			const gone = await link.request(`x-${downloadId}`, { case: "browserDownloadRead", value: { downloadId, offset: 0n, length: 10 } });
			expect(gone.body.case === "error" && gone.body.value.reason).toBe(ErrorReason.BROWSER_DOWNLOAD_GONE);
		}

		// Deleting the profile deletes the downloads too.
		await browser.clear("device-a");
		const after = await link.request("r3", { case: "browserDownloadRead", value: { downloadId: "g-1", offset: 0n, length: 10 } });
		expect(after.body.case === "error" && after.body.value.reason).toBe(ErrorReason.BROWSER_DOWNLOAD_GONE);
	});
});

describe("saving the file a tab shows", () => {
	it("copies a file of the machine for the device to read; a page, a folder or a closed takeover gives none", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		const path = join(dir, "sơ đồ #1.png");
		writeFileSync(path, "picture");
		const open = await link.request("o1", { case: "browserOpen", value: { url: pathToFileURL(path).href } });
		const takeoverId = open.body.case === "browserTakeover" ? open.body.value.takeoverId : "";
		const kept = await link.request("k1", { case: "browserFileKeep", value: { takeoverId, targetId: "" } });
		if (kept.body.case !== "browserFileKept") throw new Error("not kept");
		expect(kept.body.value.name).toBe("sơ đồ #1.png");
		const read = await link.request("r1", { case: "browserDownloadRead", value: { downloadId: kept.body.value.downloadId, offset: 0n, length: 100 } });
		expect(read.body.case === "browserDownloadData" && Buffer.from(read.body.value.data).toString()).toBe("picture");

		for (const url of ["https://example.com/", pathToFileURL(dir).href]) {
			await link.request(`n-${url}`, { case: "browserNavigate", value: { takeoverId, targetId: "", action: BrowserNavigateAction.GOTO, url } });
			const refused = await link.request(`k-${url}`, { case: "browserFileKeep", value: { takeoverId, targetId: "" } });
			expect(refused.body.case === "error" && refused.body.value.reason).toBe(ErrorReason.BROWSER_FILE_NOT_FOUND);
		}
		await link.request("e1", { case: "browserTakeoverEnd", value: { takeoverId } });
		const gone = await link.request("k2", { case: "browserFileKeep", value: { takeoverId, targetId: "" } });
		expect(gone.body.case === "error" && gone.body.value.reason).toBe(ErrorReason.TAKEOVER_GONE);
	});
});

describe("the browser as a tab of the dock", () => {
	const takeoverOf = (frame: Frame) => (frame.body.case === "browserTakeover" ? frame.body.value : undefined);

	it("a device starts the browser itself and gets one takeover that does not expire", async () => {
		const { browser } = makeBrowser({ idleMs: 100 });
		const link = await device(browser);
		const opened = takeoverOf(await link.request("o1", { case: "browserOpen", value: { url: "https://example.com/" } }));
		expect(chrome.launched).toBe(1);
		expect(opened?.threadId).toBe("");
		expect(opened?.expiresAt).toBe(0n);
		expect(opened?.url).toBe("https://example.com/");
		// Longer than the idle limit a takeover of Claude's would get.
		await new Promise((r) => setTimeout(r, 300));
		expect(browser.openTakeovers()).toHaveLength(1);
		const again = takeoverOf(await link.request("o2", { case: "browserOpen", value: {} }));
		expect(again?.takeoverId).toBe(opened?.takeoverId);
		expect(chrome.launched).toBe(1);
	});

	it("turns a takeover the machine page opened into one that does not expire", async () => {
		const { browser } = makeBrowser({ idleMs: 100 });
		const link = await device(browser);
		await browser.open(session);
		const first = takeoverOf(await link.request("c1", { case: "browserControl", value: {} }));
		expect(first?.expiresAt).not.toBe(0n);
		const opened = takeoverOf(await link.request("o1", { case: "browserOpen", value: {} }));
		expect(opened?.takeoverId).toBe(first?.takeoverId);
		expect(opened?.expiresAt).toBe(0n);
		await new Promise((r) => setTimeout(r, 300));
		expect(browser.openTakeovers()).toHaveLength(1);
	});

	it("gives a device the last picture it missed while its link was busy, once the link drains", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		const t = takeoverOf(await link.request("o1", { case: "browserOpen", value: { url: "https://example.com/" } }));
		let busy = true;
		const frames: number[] = [];
		const viewer = { frame: (f: { jpeg: Uint8Array }) => frames.push(f.jpeg.byteLength), state: () => undefined, busy: () => busy };
		await browser.view(viewer, { takeoverId: t?.takeoverId ?? "", targetId: "", on: true });
		await until(() => chrome.called("Page.startScreencast").length > 0);
		await new Promise((r) => setTimeout(r, 300));
		expect(frames).toHaveLength(0);
		busy = false;
		await until(() => frames.length === 1);
		expect(frames[0]).toBe(PICTURE.byteLength);
		browser.detach(viewer);
	});

	it("opens only http, https and file addresses", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		const refused = await link.request("o1", { case: "browserOpen", value: { url: "chrome://settings/" } });
		expect(refused.body.case === "error" && refused.body.value).toMatchObject({ reason: ErrorReason.BROWSER_ADDRESS_REFUSED, subject: "chrome://settings/" });
		expect(refused.body.case).toBe("error");
		expect(chrome.launched).toBe(0);
	});

	it("goes to an address, back, forward and reload in the tab shown", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		const t = takeoverOf(await link.request("o1", { case: "browserOpen", value: { url: "https://example.com/" } }));
		const takeoverId = t?.takeoverId ?? "";
		const nav = (id: string, action: BrowserNavigateAction, url = "") => link.request(id, { case: "browserNavigate", value: { takeoverId, targetId: "", action, url } });
		await nav("n1", BrowserNavigateAction.GOTO, "https://example.org/a");
		expect(chrome.called("Page.navigate").at(-1)?.params.url).toBe("https://example.org/a");
		await nav("n2", BrowserNavigateAction.BACK);
		expect(chrome.called("Page.navigateToHistoryEntry").at(-1)?.params.entryId).toBe(10);
		await nav("n3", BrowserNavigateAction.FORWARD);
		expect(chrome.called("Page.navigateToHistoryEntry").at(-1)?.params.entryId).toBe(12);
		await nav("n4", BrowserNavigateAction.RELOAD);
		expect(chrome.called("Page.reload")).toHaveLength(1);
		const bad = await nav("n5", BrowserNavigateAction.GOTO, "javascript:alert(1)");
		expect(bad.body.case).toBe("error");
		const none = await nav("n6", BrowserNavigateAction.GOTO, "");
		expect(none.body.case).toBe("error");
		const unknown = await nav("n7", BrowserNavigateAction.UNSPECIFIED);
		expect(unknown.body.case).toBe("error");
	});

	it("opens any file or folder of the machine by its file address, and only of this machine", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		const shot = join(dir, "screen shot.jpg");
		writeFileSync(shot, "jpeg");
		writeFileSync(join(dir, "ghi chú.txt"), "text");
		mkdirSync(join(dir, "album"));
		const t = takeoverOf(await link.request("o1", { case: "browserOpen", value: { url: pathToFileURL(shot).href } }));
		const opened = [...chrome.called("Target.createTarget"), ...chrome.called("Page.navigate")].map((c) => c.params.url);
		expect(opened).toContain(pathToFileURL(shot).href);
		const takeoverId = t?.takeoverId ?? "";
		const nav = (id: string, url: string) => link.request(id, { case: "browserNavigate", value: { takeoverId, targetId: "", action: BrowserNavigateAction.GOTO, url } });
		for (const [id, file] of [
			["n1", join(dir, "ghi chú.txt")],
			["n2", join(dir, "album")],
			["n3", shot],
		] as const) {
			expect((await nav(id, pathToFileURL(file).href)).body.case, file).toBe("ack");
			expect(chrome.called("Page.navigate").at(-1)?.params.url).toBe(pathToFileURL(file).href);
		}
		// What does not open says why, for the device to say in its language.
		const missing = await nav("n4", pathToFileURL(join(dir, "missing.mp4")).href);
		expect(missing.body.case === "error" && missing.body.value).toMatchObject({ reason: ErrorReason.BROWSER_FILE_NOT_FOUND, subject: join(dir, "missing.mp4") });
		const elsewhere = await nav("n5", "file://otherhost/share/a.jpg");
		expect(elsewhere.body.case === "error" && elsewhere.body.value).toMatchObject({ reason: ErrorReason.BROWSER_FILE_NOT_LOCAL, subject: "otherhost" });
		// Claude's own tools still open http and https only.
		await expect(browser.open(session, pathToFileURL(shot).href)).rejects.toThrow(/http and https/);
	});

	it("opens a PDF of the machine in tunelo's viewer, and answers only the viewer's address", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		const pdf = join(dir, "Hợp đồng.pdf");
		writeFileSync(pdf, "%PDF-1.4 test");
		const t = takeoverOf(await link.request("o1", { case: "browserOpen", value: { url: "https://example.com/" } }));
		const takeoverId = t?.takeoverId ?? "";
		// Every tab holds the viewer's address, and nothing else.
		expect(chrome.called("Fetch.enable").at(-1)?.params).toEqual({ patterns: [{ urlPattern: "https://tunelo-pdf.invalid/*" }] });

		const goto = await link.request("n1", { case: "browserNavigate", value: { takeoverId, targetId: "", action: BrowserNavigateAction.GOTO, url: pathToFileURL(pdf).href } });
		expect(goto.body.case).toBe("ack");
		const viewer = String(chrome.called("Page.navigate").at(-1)?.params.url);
		expect(viewer).toMatch(/^https:\/\/tunelo-pdf\.invalid\/[0-9a-f]{32}\/H%E1%BB%A3p%20%C4%91%E1%BB%93ng\.pdf$/);
		const target = chrome.called("Page.navigate").at(-1)?.sessionId?.slice(1) ?? "";
		// Devices are told the PDF's own address, so they show its path.
		await link.request("v1", { case: "browserView", value: { takeoverId, targetId: "", on: true, maxWidth: 800, maxHeight: 600 } });
		await until(() => of(link, "browserState").some((f) => f.body.case === "browserState" && f.body.value.tabs.some((tab) => tab.url === pathToFileURL(pdf).href && tab.title === "Hợp đồng.pdf")));

		const answer = async (requestId: string, url: string) => {
			chrome.requestPaused(target, requestId, url);
			await until(() => chrome.calls.some((c) => c.method.startsWith("Fetch.") && c.method !== "Fetch.enable" && c.params.requestId === requestId));
			const call = chrome.calls.find((c) => c.params.requestId === requestId && c.method !== "Fetch.enable");
			const body = typeof call?.params.body === "string" ? Buffer.from(call.params.body, "base64").toString() : "";
			return { method: call?.method, status: call?.params.responseCode, body };
		};
		const page = await answer("r1", viewer);
		expect(page.status).toBe(200);
		expect(page.body).toContain("<title>Hợp đồng.pdf</title>");
		expect(page.body).toContain('/_/pdf.min.mjs');
		const file = await answer("r2", new URL("file", viewer).href);
		expect(file).toMatchObject({ status: 200, body: "%PDF-1.4 test" });
		expect((await answer("r3", "https://tunelo-pdf.invalid/_/pdf.worker.min.mjs")).body).toBe("export const worker = 1;");
		// A ticket nobody was given names no file.
		expect((await answer("r4", `https://tunelo-pdf.invalid/${"0".repeat(32)}/file`)).status).toBe(404);
		// Another address the tab asks for goes on as it would.
		expect((await answer("r5", "https://example.com/x")).method).toBe("Fetch.continueRequest");

		// In a new tab the viewer is only gone to once the tab is watched.
		await link.request("n2", { case: "browserNavigate", value: { takeoverId, targetId: "", action: BrowserNavigateAction.NEW_TAB, url: pathToFileURL(pdf).href } });
		expect(chrome.called("Target.createTarget").at(-1)?.params.url).toBe("about:blank");
		expect(String(chrome.called("Page.navigate").at(-1)?.params.url)).toMatch(/^https:\/\/tunelo-pdf\.invalid\//);
	});

	it("opens a tab and shows it, and closes one so the viewer goes on with another", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		const t = takeoverOf(await link.request("o1", { case: "browserOpen", value: { url: "https://example.com/" } }));
		const takeoverId = t?.takeoverId ?? "";
		await link.request("v1", { case: "browserView", value: { takeoverId, targetId: "", on: true, maxWidth: 800, maxHeight: 600 } });
		await link.request("n1", { case: "browserNavigate", value: { takeoverId, targetId: "", action: BrowserNavigateAction.NEW_TAB, url: "https://example.net/" } });
		await until(() => of(link, "browserState").some((f) => f.body.case === "browserState" && f.body.value.tabs.length === 3));
		const shown = of(link, "browserState").at(-1);
		const tabs = shown?.body.case === "browserState" ? shown.body.value.tabs : [];
		expect(tabs.some((x) => x.url === "https://example.net/")).toBe(true);
		// The new tab is streamed at the size the device asked for.
		expect(chrome.called("Page.startScreencast").at(-1)?.params).toMatchObject({ maxWidth: 800, maxHeight: 600 });
		const current = shown?.body.case === "browserState" ? shown.body.value.targetId : "";
		await link.request("n2", { case: "browserNavigate", value: { takeoverId, targetId: current, action: BrowserNavigateAction.CLOSE_TAB, url: "" } });
		await until(() => chrome.called("Target.closeTarget").length === 1);
		await until(() => {
			const last = of(link, "browserState").at(-1);
			return last?.body.case === "browserState" && last.body.value.tabs.length === 2 && last.body.value.targetId !== current;
		});
	});

	it("closes the sign-in prompt Edge opens on a fresh profile instead of listing it as a tab", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		chrome.addTab("edge://sync-confirmation-dialog/");
		const t = takeoverOf(await link.request("o1", { case: "browserOpen", value: { url: "https://example.com/" } }));
		await until(() => chrome.called("Target.closeTarget").length === 1);
		// One that appears later is closed too.
		chrome.openPage("edge://sync-confirmation-dialog/");
		await until(() => chrome.called("Target.closeTarget").length === 2);
		await link.request("v1", { case: "browserView", value: { takeoverId: t?.takeoverId ?? "", targetId: "", on: true, maxWidth: 0, maxHeight: 0 } });
		const state = of(link, "browserState").at(-1);
		const urls = state?.body.case === "browserState" ? state.body.value.tabs.map((x) => x.url) : [];
		expect(urls.some((u) => u.startsWith("edge://"))).toBe(false);
	});

	it("closing the dock's tab closes the browser and every process of it", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		const t = takeoverOf(await link.request("o1", { case: "browserOpen", value: {} }));
		const ended = await link.request("e1", { case: "browserTakeoverEnd", value: { takeoverId: t?.takeoverId ?? "" } });
		expect(ended.body.case).toBe("ack");
		expect(chrome.stopped).toBe(1);
		expect(browser.openTakeovers()).toHaveLength(0);
		await until(() => !browser.running());
		// Opening it again starts a new one.
		await link.request("o2", { case: "browserOpen", value: {} });
		expect(chrome.launched).toBe(2);
	});

	it("closing the last tab closes the browser", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		const t = takeoverOf(await link.request("o1", { case: "browserOpen", value: {} }));
		await link.request("n1", { case: "browserNavigate", value: { takeoverId: t?.takeoverId ?? "", targetId: "", action: BrowserNavigateAction.CLOSE_TAB, url: "" } });
		expect(chrome.called("Target.closeTarget")).toHaveLength(0);
		expect(chrome.stopped).toBe(1);
		expect(browser.openTakeovers()).toHaveLength(0);
	});

	it("keeps the browser while Claude waits on the user in it: the last tab is emptied instead", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		const waiting = browser.requestTakeover(session, { reason: "Sign in" });
		waiting.catch(() => undefined);
		await until(() => browser.openTakeovers().length === 1);
		const t = takeoverOf(await link.request("o1", { case: "browserOpen", value: {} }));
		await link.request("n1", { case: "browserNavigate", value: { takeoverId: t?.takeoverId ?? "", targetId: "", action: BrowserNavigateAction.CLOSE_TAB, url: "" } });
		expect(chrome.called("Page.navigate").at(-1)?.params.url).toBe("about:blank");
		await link.request("e1", { case: "browserTakeoverEnd", value: { takeoverId: t?.takeoverId ?? "" } });
		expect(chrome.stopped).toBe(0);
		expect(browser.running()).toBe(true);
		expect(browser.openTakeovers().map((x) => x.threadId)).toEqual([session.threadId]);
	});

	it("refuses navigation on a takeover that is no longer open", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		await link.request("o1", { case: "browserOpen", value: {} });
		const gone = await link.request("n1", { case: "browserNavigate", value: { takeoverId: "nope", targetId: "", action: BrowserNavigateAction.RELOAD, url: "" } });
		expect(gone.body.case === "error" && gone.body.value.reason).toBe(ErrorReason.TAKEOVER_GONE);
	});
});

describe("passkeys", () => {
	it("virtual_authenticator gives every tab, new ones too, the same test passkeys, and takes them away", async () => {
		const { browser } = makeBrowser();
		await browser.open(session);
		const on = await browser.setVirtualAuthenticator(session, true);
		expect(on).toMatchObject({ enabled: true, tabs: 1 });
		expect(chrome.called("WebAuthn.addVirtualAuthenticator")[0]?.params).toMatchObject({
			options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, isUserVerified: true, automaticPresenceSimulation: true },
		});
		await browser.open(session, "https://app.localhost/signup");
		await until(() => chrome.called("WebAuthn.addVirtualAuthenticator").length === 2);
		const [first, second] = [...chrome.tabs.keys()];
		chrome.credentialAdded(first ?? "", "cred-1");
		await until(() => chrome.called("WebAuthn.addCredential").length === 1);
		expect(chrome.called("WebAuthn.addCredential")[0]).toMatchObject({ sessionId: `S${second}`, params: { authenticatorId: `A${second}` } });

		// Pages asking for a passkey now use it: nobody is told.
		chrome.passkeyWanted(second ?? "", "create");
		await new Promise((r) => setTimeout(r, 50));
		expect(browser.takeNotices(session.key)).toEqual([]);

		expect(await browser.setVirtualAuthenticator(session, false)).toEqual({ enabled: false });
		expect(chrome.called("WebAuthn.removeVirtualAuthenticator")).toHaveLength(2);
	});

	it("a page asking for a real passkey is told to the devices and, once, to the sessions that used the browser", async () => {
		const { browser } = makeBrowser();
		const link = await device(browser);
		await browser.open(session, "https://github.com/login");
		const tab = [...chrome.tabs.values()].find((t) => t.url === "https://github.com/login");
		await until(() => chrome.called("Runtime.enable").length === 2);
		chrome.passkeyWanted(tab?.targetId ?? "", "get");
		await until(() => of(link, "passkeyNotice").length === 1);
		const notice = of(link, "passkeyNotice")[0];
		expect(notice?.body.case === "passkeyNotice" && notice.body.value).toMatchObject({ origin: "https://github.com", create: false, threadId: "thread-a" });
		const told = browser.takeNotices(session.key);
		expect(told).toHaveLength(1);
		expect(told[0]).toContain("https://github.com");
		expect(browser.takeNotices(session.key)).toEqual([]);
		// The same site and kind again soon: held back.
		chrome.passkeyWanted(tab?.targetId ?? "", "get");
		await new Promise((r) => setTimeout(r, 50));
		expect(of(link, "passkeyNotice")).toHaveLength(1);
		// Claude waiting on a takeover hears of it in the result.
		const waiting = browser.requestTakeover(session, { reason: "Pick another way to sign in" });
		await until(() => browser.openTakeovers().length === 1);
		chrome.passkeyWanted(tab?.targetId ?? "", "create");
		await until(() => of(link, "passkeyNotice").length === 2);
		browser.end(browser.openTakeovers()[0]?.takeoverId ?? "", "phone");
		expect((await waiting).passkey_requests).toEqual(["https://github.com"]);
	});

	it("the page script wraps WebAuthn calls, not passkey autofill, and passes them on", () => {
		const calls: string[] = [];
		const told: string[] = [];
		const credentials = {
			create: async (o: unknown) => (calls.push(`create ${JSON.stringify(o)}`), "made"),
			get: async (o: unknown) => (calls.push(`get ${JSON.stringify(o)}`), "got"),
		};
		const scope = { navigator: { credentials }, [PASSKEY_BINDING]: (kind: string) => told.push(kind) };
		new Function("globalThis", "navigator", PASSKEY_SCRIPT)(scope, scope.navigator);
		void credentials.get({ publicKey: {}, mediation: "conditional" });
		void credentials.get({ password: true });
		void credentials.create({ publicKey: {} });
		expect(told).toEqual(["create"]);
		expect(calls).toHaveLength(3);
	});
});

describe("input", () => {
	it("maps keys, text and the wheel to DevTools commands", () => {
		expect(inputCommands({ kind: "key", key: { key: "a", code: "KeyA", text: "a", modifiers: 0 } }).map((c) => c.params.type)).toEqual(["keyDown", "keyUp"]);
		const enter = inputCommands({ kind: "key", key: { key: "Enter", code: "Enter", text: "", modifiers: 0 } })[0]?.params;
		expect(enter).toMatchObject({ type: "keyDown", windowsVirtualKeyCode: 13, text: "\r" });
		const back = inputCommands({ kind: "key", key: { key: "Backspace", code: "Backspace", text: "", modifiers: 0 } })[0]?.params;
		expect(back).toMatchObject({ type: "rawKeyDown", windowsVirtualKeyCode: 8 });
		const selectAll = inputCommands({ kind: "key", key: { key: "a", code: "KeyA", text: "", modifiers: 4 } })[0]?.params;
		expect(selectAll).toMatchObject({ type: "rawKeyDown", commands: ["selectAll"] });
		const wheel = inputCommands({ kind: "mouse", mouse: { type: "wheel", x: 1, y: 2, button: 0, clickCount: 0, deltaX: 0, deltaY: 300, modifiers: 0 } })[0]?.params;
		expect(wheel).toMatchObject({ type: "mouseWheel", deltaY: 300, button: "none" });
		expect(() => inputCommands({ kind: "mouse", mouse: { type: "down", x: Number.NaN, y: 0, button: 0, clickCount: 1, deltaX: 0, deltaY: 0, modifiers: 0 } })).toThrow(InputError);
		expect(() => inputCommands({ kind: "text", text: "x".repeat(1001) })).toThrow(InputError);
	});
});

describe("Claude's side", () => {
	it("the browser tools are only for a session tunelo opened", async () => {
		const { browser } = makeBrowser();
		const host = new McpHost(dir, { browser: () => browser, localWrites: () => false, enabledGroups: () => [] });
		const local = host.open("https://tunnel.example");
		expect((await host.call(local, "browser", "open_browser", {})).isError).toBe(true);
		const ticket = host.tickets.issue("thread-z");
		const id = host.open("https://tunnel.example", ticket);
		const opened = await host.call(id, "browser", "open_browser", { url: "https://example.net/" });
		expect(opened.isError).toBeFalsy();
		expect(JSON.parse(opened.content[0]?.type === "text" ? opened.content[0].text : "{}")).toMatchObject({ tab: { url: "https://example.net/" } });
		expect((await host.call(id, "browser", "erase_profile", {})).isError).toBe(true);
		expect((await host.call(id, "constructor", "x", {})).isError).toBe(true);
		const waiting = host.call(id, "browser", "request_takeover", { reason: "Sign in" });
		await until(() => browser.openTakeovers().length === 1);
		host.release(ticket);
		const ended = await waiting;
		expect(ended.isError).toBe(true);
	});

	it("request_takeover needs no approval card; notices reach Claude once, after a tool", async () => {
		const signal = new AbortController().signal;
		type Hook = typeof asksOnDeviceHook;
		const pre = { hook_event_name: "PreToolUse", tool_name: "mcp__tunelo__request_takeover", tool_input: {}, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: "", permission_mode: "default" };
		expect(await asksOnDeviceHook(pre as Parameters<Hook>[0], undefined, { signal })).toMatchObject({ hookSpecificOutput: { permissionDecision: "allow" } });
		const open = { ...pre, tool_name: "mcp__tunelo__open_browser" };
		expect(await asksOnDeviceHook(open as Parameters<Hook>[0], undefined, { signal })).toEqual({});

		const queue = ["tunelo: the page https://x.example asked for a passkey"];
		const hook = browserNoticeHook(() => queue.splice(0));
		const post = { ...pre, hook_event_name: "PostToolUse", tool_response: "ok" };
		expect(await hook(post as Parameters<Hook>[0], undefined, { signal })).toMatchObject({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: queue[0] ?? expect.stringContaining("passkey") } });
		expect(await hook(post as Parameters<Hook>[0], undefined, { signal })).toEqual({});
	});
});
