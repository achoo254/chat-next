// Render check of the visual harness: builds it, serves it with `vite
// preview`, opens each page at each viewport in light and dark, and fails
// on any console error or page error. The harness logs every horizontal
// overflow it finds (auditOverflow in main.tsx) as a console error, so a
// horizontal scrollbar anywhere fails the check.
//
//   node test/visual/render-check.ts [out-dir] [page-filter]
//
// out-dir ("" for none) receives a screenshot per page; page-filter keeps
// the pages whose name contains it.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build, preview } from "vite";

const APP_DIR = fileURLToPath(new URL("../../", import.meta.url));
const CONFIG = join(APP_DIR, "test/visual/vite.config.ts");
const PORT = 5174;

/** Harness pages: name → query (?at= screen, ?open= scenario). */
export const PAGES: Readonly<Record<string, string>> = {
	ops: "?at=ops",
	channel: "?at=channel",
	// The owner's report: own short posts, a link preview and the info column, hover actions on.
	"channel-hover": "?at=channel&open=hover-all",
	// Posts with a picture or voice message: as wide as it, their hover actions inside the list.
	"channel-media": "?at=channel-media",
	"channel-media-hover": "?at=channel-media&open=hover-all",
	"ops-hover": "?at=ops&open=hover-all",
	"channel-bare": "?at=channel&open=hover-bare",
	// Reaction pills on short own and others' messages in a small group (faces), info open and closed.
	"reactions-hover": "?at=owned&open=hover-all",
	"reactions-bare": "?at=owned&open=hover-bare",
	// Bubble grouping, in-bubble time, own bubbles on the solid fill: runs, a reply, a link, code, a day break.
	bubbles: "?at=cafe",
	lan: "?at=lan",
	// Forwarding with a comment: the dialog's message box (plain-text-box.tsx) with two lines.
	forward: "?at=ops&open=forward",
	// Profile of another person: tone banner, action tiles, contact card, detail cards.
	profile: "?at=ops&open=profile",
	// Inline mode: a bot's results as a list attached to the composer, one highlighted by the arrows.
	"inline-bot": "?at=ops&open=inline-bot",
	// The message box: one panel for emoji and stickers, markdown shown as formatting.
	"compose-emoji": "?at=ops&open=emoji-all",
	"compose-stickers": "?at=ops&open=stickers",
	"compose-formats": "?at=ops&open=compose-formats",
	media: "?at=media",
	"media-info": "?at=media&open=info",
	"media-shared": "?at=media&open=shared-media",
	"media-viewer": "?at=media&open=viewer",
	"media-upload": "?at=media&open=upload",
	"media-attach": "?at=media&open=attach",
	// Search (mockups/search.html): merged, filters, empty, server failure, in a chat.
	search: "?open=search-merged",
	"search-filters": "?open=search-filters",
	"search-empty": "?open=search-empty",
	"search-error": "?open=search-error",
	"search-in-chat": "?at=ops&open=search-in-chat",
	"search-in-chat-sender": "?at=ops&open=search-in-chat-sender",
	// Developer Console tabs (mockups/console.html): Hồ sơ, Token, Nhận update (webhook, long poll), Số liệu.
	"console-profile": "?at=console-profile",
	"console-token": "?at=console-token",
	"console-webhook": "?at=console-webhook",
	"console-poll": "?at=console-poll",
	"console-stats": "?at=console-stats",
	"settings-notifications": "?at=settings-notifications",
	"settings-app": "?at=settings-app",
	"settings-appearance": "?at=settings-appearance",
	"settings-mcp": "?at=settings-mcp",
	"settings-bridge": "?at=settings-bridge",
	"bridge-chat": "?at=bridge-chat",
	// Pictures with a failed-send note, a long caption, a quote and reactions: each bubble is as wide as its picture.
	"bridge-media": "?at=bridge-media",
	"settings-bridge-list": "?at=settings-bridge&open=bridge-list",
	"settings-bridge-pick": "?at=settings-bridge&open=bridge-pick",
	// AI Agent: the sessions of every machine, the "Cần bạn" board, an unpaired machine, the machines page;
	// a session with markdown, the docked prompt, the status bar's details, the changes panel and "@" files.
	"machine-chat": "?at=machine-chat",
	// The terminal's text: Vietnamese, dim and coloured lines (RENDER_DPR=2 for a Retina capture).
	"machine-terminal-text": "?at=machine-terminal&open=terminal-sample",
	// A session in its terminal: the "Trò chuyện | Terminal" switch, the path pill and "Kết thúc" in the header.
	"machine-session-terminal": "?at=machine-session-terminal",
	// The scenes of a session pane: the mascot for a session with nothing in it, the terminal drawing while it opens.
	"machine-session-empty": "?at=machine-session-empty",
	"machine-terminal-loading": "?at=machine-terminal-loading",
	"machine-home": "?at=machine-home",
	"machine-need": "?at=machine-need",
	"machine-unpaired": "?at=machine-unpaired",
	"machine-offline": "?at=machine-offline",
	"machine-list": "?at=machine-list",
	"machine-markdown": "?at=machine-chat&open=markdown",
	"machine-account": "?at=machine-chat&open=account-menu",
	"machine-limit": "?at=machine-limit",
	// "Terminal đang chạy trên máy" on the machine's page: shells and AIs, open on a device, unwatched and exited.
	"machine-info-terminals": "?at=machine-info&open=terminal-sessions",
	"machine-info-terminals-stop": "?at=machine-info&open=terminal-stop-idle",
	// The terminal's "+" menu with the machine's sessions no tab shows, one stop button armed ("Dừng?").
	"machine-terminal-menu": "?at=machine-terminal&open=terminal-menu-stop",
	// The machine's browser: Claude's takeover card, the live view (desktop: over the session; phone: full screen),
	// and a page asking for a passkey.
	"machine-takeover": "?at=machine-takeover&open=takeover-card",
	"machine-takeover-view": "?at=machine-takeover&open=takeover-view",
	"machine-passkey": "?at=machine-passkey&open=passkey-card",
	"machine-details": "?at=machine-chat&open=status-details",
	// A turn's numbers.
	"machine-turn-details": "?at=machine-chat&open=turn-details",
	// The workspace panel (Explorer and Source Control, as in Orca): the tree, a preview, git, a diff, the secret-file confirmation.
	"machine-workspace-explorer": "?at=machine-chat&open=workspace-explorer",
	"machine-workspace-preview": "?at=machine-chat&open=workspace-preview",
	"machine-workspace-scm": "?at=machine-chat&open=workspace-scm",
	"machine-workspace-branch-menu": "?at=machine-chat&open=workspace-branch-menu",
	"machine-workspace-diff": "?at=machine-chat&open=workspace-diff",
	"machine-workspace-confirm": "?at=machine-chat&open=workspace-confirm",
	// Changing files: an entry's actions, an edit refused because the file changed, deleting, an upload whose name is taken.
	"machine-workspace-entry-menu": "?at=machine-chat&open=workspace-entry-menu",
	"machine-workspace-edit": "?at=machine-chat&open=workspace-edit",
	"machine-workspace-delete": "?at=machine-chat&open=workspace-delete",
	"machine-workspace-upload": "?at=machine-chat&open=workspace-upload",
	"machine-workspace-drag": "?at=machine-chat&open=workspace-drag",
	"machine-workspace-moved": "?at=machine-chat&open=workspace-moved",
	"machine-mention": "?at=machine-chat&open=mention",
	"machine-slash": "?at=machine-chat&open=slash",
	// Attachments: the drop zone while files are dragged, the tray with an image and a document, an upload in progress.
	"machine-attach-drop": "?at=machine-chat&open=attach-drop",
	"machine-attach-tray": "?at=machine-chat&open=attach-tray",
	"machine-attach-progress": "?at=machine-chat&open=attach-progress",
	"machine-attach-history": "?at=machine-chat&open=attach-history",
	"machine-attach-preview": "?at=machine-chat&open=attach-preview",
	"machine-held": "?at=machine-held",
	"machine-slash-mark": "?at=machine-chat&open=slash-mark",
	// Archive and delete: the session's menu and the delete confirmation.
	"machine-thread-menu": "?at=machine-chat&open=thread-menu",
	"machine-thread-delete": "?at=machine-chat&open=thread-delete",
	// Projects: the column by project and workspace (git branch, state, "+"); "Thêm dự án" from a folder.
	"machine-projects": "?at=machine-home",
	"machine-add-project": "?at=machine-chat&open=add-project",
	"add-project-hosts": "?at=add-project-hosts&hosts=2&open=pick-folder",
	"add-project-hosts-switch": "?at=add-project-hosts&hosts=2&open=pick-folder-switch",
	"add-project-hosts-three": "?at=add-project-hosts&hosts=3&open=pick-folder",
	"machine-new-session": "?at=machine-sessions&open=new-session",
	"machine-new-session-existing": "?at=machine-sessions&open=new-session-existing",
	"machine-info": "?at=machine-info",
	"machine-sidebar-shells": "?at=machine-home&open=sidebar-shells",
	"machine-sidebar-archived": "?at=machine-home&open=sidebar-archived",
	"machine-add": "?at=machine-add",
	// Knowledge: "Gần đây" (phones: its first page), a document, the reason AI cannot read one, search with
	// its tags, a tag's documents, uploads, the trash, a document that cannot open, read-only while data
	// moves, and «Lưu vào Knowledge» from a message.
	kb: "?at=kb",
	"kb-doc": "?at=kb-doc",
	"kb-hidden": "?at=kb-hidden",
	"kb-search": "?at=kb-search&open=kb-search",
	"kb-tag": "?at=kb-tag",
	"kb-uploads": "?at=kb-uploads",
	"kb-trash": "?at=kb-trash",
	"kb-gone": "?at=kb-gone",
	"kb-read-only": "?at=kb-read-only",
	"kb-save": "?at=kb-save&open=kb-save",
	"kb-edit": "?at=kb-edit",
	"kb-new": "?at=kb-new",
	"kb-conflict": "?at=kb-conflict",
	"kb-merge": "?at=kb-conflict&open=kb-merge",
	"kb-history": "?at=kb-history",
	"kb-memory": "?at=kb-memory",
	"kb-drafts": "?at=kb-drafts",
	"kb-signout": "?at=kb-signout&open=kb-signout",
	"kb-pdf": "?at=kb-pdf&open=kb-pdf",
	"kb-pdf-blocked": "?at=kb-pdf-blocked",
	"kb-present": "?at=kb-present",
	"kb-present-steps": "?at=kb-present-steps",
	"kb-shared-files": "?at=kb-shared-files&open=kb-shared-files",
};

/** Device pixel ratio of the captures: RENDER_DPR=2 checks Retina rendering (1 by default). */
const DPR = Number(process.env.RENDER_DPR ?? "1") === 2 ? 2 : 1;

export const VIEWPORTS = [
	{ width: 1000, height: 700 },
	{ width: 1333, height: 780 },
	{ width: 390, height: 844 },
] as const;

const THEMES = ["light", "dark"] as const;

async function main(): Promise<void> {
	const [outArg = "", filter = ""] = process.argv.slice(2);
	const outDir = outArg === "" ? undefined : outArg;
	await build({ root: join(APP_DIR, "test/visual"), configFile: CONFIG, logLevel: "warn" });
	const server = await preview({ configFile: CONFIG, root: join(APP_DIR, "test/visual"), logLevel: "warn" });
	const browser = await chromium.launch();
	let failures = 0;
	let runs = 0;
	try {
		if (outDir !== undefined) await mkdir(outDir, { recursive: true });
		for (const [name, query] of Object.entries(PAGES)) {
			if (filter !== "" && !name.includes(filter)) continue;
			for (const viewport of VIEWPORTS) {
				for (const theme of THEMES) {
					runs++;
					const context = await browser.newContext({ viewport, deviceScaleFactor: DPR });
					const page = await context.newPage();
					const errors: string[] = [];
					page.on("console", (message) => {
						if (message.type() === "error") errors.push(message.text());
					});
					page.on("pageerror", (error) => errors.push(error.message));
					const separator = query === "" ? "?" : "&";
					await page.goto(`http://localhost:${PORT}/${query}${separator}theme=${theme}`, { waitUntil: "load", timeout: 60_000 });
					const label = `${name} ${viewport.width}x${viewport.height} ${theme}`;
					if (outDir !== undefined) await page.screenshot({ path: join(outDir, `${name}-${viewport.width}-${theme}.png`) });
					if (errors.length > 0) {
						failures++;
						console.log(`FAIL ${label}`);
						for (const error of errors) console.log(`  ${error}`);
					} else {
						console.log(`ok   ${label}`);
					}
					await context.close();
				}
			}
		}
	} finally {
		await browser.close();
		await new Promise<void>((resolve, reject) => server.httpServer.close((err) => (err ? reject(err) : resolve())));
	}
	console.log(`${runs} renders, ${failures} with errors`);
	if (failures > 0) process.exitCode = 1;
}

await main();
