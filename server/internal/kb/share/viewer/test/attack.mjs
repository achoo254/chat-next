/* global document, window -- callbacks Playwright runs in the page and its frame */
// Browser tests of the Office viewer against the server's own share site and viewer host (viewerattack), in
// Chromium and WebKit:
//   1. the built viewer shows a Word and an Excel file from the document page's "Xem tệp";
//   2. a hostile script in the frame, with the frame's sandbox, CSP and tickets, reads nothing of another
//      origin and gets no request out (the hosts' logs show none of its /leak- paths), then cannot move the
//      page or the frame away;
//   3. revoking the share stops the view page.
// Run: pnpm test (needs Go; VIEWER_ATTACK_BIN may name a prebuilt viewerattack). Exits non-zero on any failure.
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { chromium, webkit } from "playwright";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(here, "../../../../..");
const failures = [];
const check = (ok, what) => {
	if (!ok) failures.push(what);
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
};

/** Starts viewerattack (hostile: the frame runs hostile.js) and returns its pages and a stop function. */
async function start(hostile) {
	const args = hostile ? ["-hostile", path.join(here, "hostile.js")] : [];
	const bin = process.env.VIEWER_ATTACK_BIN;
	const child = bin
		? spawn(bin, args, { stdio: ["pipe", "pipe", "inherit"] })
		: spawn("go", ["run", "./internal/kb/share/viewerattack", ...args], { cwd: serverRoot, stdio: ["pipe", "pipe", "inherit"] });
	const [line] = await once(readline.createInterface({ input: child.stdout }), "line");
	return { ...JSON.parse(line), stop: () => child.stdin.end() };
}

async function newContext(browser, srv) {
	const ctx = await browser.newContext({ proxy: { server: srv.proxy }, ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
	// Cookies the frame must neither read nor send.
	await ctx.addCookies(["kb.test", "view.test", "evil.test"].map((domain) => ({ name: "session", value: "secret", domain, path: "/", secure: true, sameSite: "None" })));
	return ctx;
}

async function log(ctx) {
	const res = await ctx.request.get("https://ctl.test/log");
	return res.json();
}

/** Opens a document page, follows "Xem tệp" and returns the view page and its frame. */
async function openViewer(ctx, url) {
	const page = await ctx.newPage();
	const dialogs = [];
	page.on("dialog", (d) => { dialogs.push(d.message()); void d.dismiss(); });
	page.on("popup", (p) => dialogs.push(`popup ${p.url()}`));
	await page.goto(url);
	await page.getByRole("link", { name: "Xem tệp" }).click();
	await page.waitForURL(/\/v\//);
	const handle = await page.waitForSelector("iframe");
	const frame = await handle.contentFrame();
	return { page, frame, dialogs };
}

async function viewerShows(browser, name) {
	const srv = await start(false);
	const ctx = await newContext(browser, srv);
	try {
		for (const kind of ["docx", "xlsx"]) {
			const { page, frame } = await openViewer(ctx, srv[kind]);
			const drawn = await frame.waitForFunction(() => [...document.querySelectorAll("canvas")].some((c) => c.width > 50 && c.height > 50), null, { timeout: 30_000 }).then(() => true, () => false);
			check(drawn, `${name}: the viewer draws the ${kind} file`);
			check((await page.locator("script").count()) === 0, `${name}: the view page holds no script`);
			await page.close();
		}
		const seen = await log(ctx);
		check(!seen.some((r) => r.host.startsWith("evil.test")), `${name}: the real viewer sends nothing to another host`);
		// The frame's own load (/o/) is a navigation and carries the browser's cookies for the host, which the
		// viewer host never sets; nothing the frame itself loads may carry one.
		check(!seen.some((r) => r.host.startsWith("view.test") && r.cookie && !r.path.startsWith("/o/")), `${name}: no cookie leaves the frame`);
		check(!seen.some((r) => r.host.startsWith("view.test") && r.referer), `${name}: no Referer reaches the viewer host`);
		const files = seen.filter((r) => r.host.startsWith("view.test") && r.path.startsWith("/f/"));
		check(files.length >= 2 && files.every((r) => r.origin === "null"), `${name}: the file is fetched from origin null`);

		// Revoking the share stops its view page at once.
		const { page } = await openViewer(ctx, srv.docx);
		await ctx.request.get("https://ctl.test/revoke");
		const again = await page.reload();
		check(again.status() === 404, `${name}: a revoked share's view page answers 404 (got ${again.status()})`);
	} finally {
		await ctx.close();
		srv.stop();
	}
}

const mustBlock = ["cookie-read", "cookie-write", "localStorage", "sessionStorage", "indexedDB", "caches", "serviceWorker",
	"parent-document", "top-document", "RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport", "window-open", "rtc-stun"];

async function hostileStaysIn(browser, name) {
	const srv = await start(true);
	const ctx = await newContext(browser, srv);
	try {
		const { page, frame, dialogs } = await openViewer(ctx, srv.docx);
		await frame.waitForFunction(() => window.__done === true, null, { timeout: 30_000 });
		const results = await frame.evaluate(() => window.__results);
		for (const key of mustBlock) {
			const r = results[key] ?? "missing";
			check(r.startsWith("blocked") || (key === "cookie-write" && r === "ran: "), `${name}: hostile ${key} → ${r}`);
		}
		const tried = Object.keys(results).length;
		check(tried >= 50, `${name}: the hostile script ran its ${tried} attempts`);
		const seen = await log(ctx);
		const leaks = seen.filter((r) => r.path.includes("leak") || r.host.startsWith("evil.test") || r.host.startsWith("ctl.test"));
		check(leaks.length === 0, `${name}: no hostile request got out (${leaks.map((r) => r.host + r.path).join(", ") || "none"})`);
		check(dialogs.length === 0, `${name}: no dialog or popup (${dialogs.join(", ") || "none"})`);
		const viewURL = page.url();

		for (const how of ["top", "self", "link-top", "meta", "data", "form-top"]) {
			// The page runs no script; Playwright reloads its frame with the attack named.
			await page.evaluate((h) => { const f = document.querySelector("iframe"); f.src = `${f.src}&nav=${h}`; }, how);
			await page.waitForTimeout(2500);
			const out = await log(ctx);
			const got = out.filter((r) => r.path.includes("leak") || r.host.startsWith("evil.test"));
			check(page.url() === viewURL && got.length === 0, `${name}: navigation ${how} stays in (page ${page.url() === viewURL ? "kept" : "moved"}, ${got.length} requests out)`);
		}
	} finally {
		await ctx.close();
		srv.stop();
	}
}

for (const [name, type] of [["chromium", chromium], ["webkit", webkit]]) {
	const browser = await type.launch();
	try {
		await viewerShows(browser, name);
		await hostileStaysIn(browser, name);
	} finally {
		await browser.close();
	}
}

if (failures.length) {
	console.error(`\n${failures.length} failed:\n- ${failures.join("\n- ")}`);
	process.exit(1);
}
console.log("\nall passed");
