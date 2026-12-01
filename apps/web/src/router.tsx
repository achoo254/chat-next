// Minimal history-based routing: a handful of screens do not justify a router library.
import { useSyncExternalStore, type MouseEvent, type ReactNode } from "react";

export type SettingsTab = "profile" | "privacy" | "blocked" | "notifications" | "appearance" | "shortcuts" | "app" | "account" | "mcp" | "assistant" | "advisor" | "bridge" | "feedback";

/**
 * What the chat column shows next to the conversation list: the chat, its
 * admin page, the banned list, or the incoming webhooks (list, new, one hook).
 */
export type ChatPanel = "chat" | "admin" | "banned" | "hooks" | "hook-new" | "hook";

/** Developer Console pages: the bot list, a new bot, or one bot's section. */
export type ConsolePage =
	| { readonly page: "list" }
	| { readonly page: "new" }
	| { readonly page: "bot"; readonly botId: number; readonly tab: ConsoleTab };

export type ConsoleTab = "profile" | "token" | "updates" | "dead-letters" | "stats" | "commands" | "mini-app";

/**
 * "AI Agent" pages (ADR 0013): the AI sessions of every machine, at /ai
 * (/machines/* of before redirects there). `machine` is the machine id as
 * text, or "local" for the agent on this computer in development builds.
 */
export type MachinesView =
	/** The sessions column; wide screens show the "Cần bạn" board beside it. */
	| { readonly page: "list" }
	/** The "Cần bạn" board of every machine (what phones open from the list). */
	| { readonly page: "need" }
	/** «Liên hệ»: the people and groups of Chat, each with its session and whether its new messages go into it. */
	| { readonly page: "contacts" }
	/** Managing the machines: the list and the account's devices, adding, details. */
	| { readonly page: "machines" }
	| { readonly page: "add" }
	/** Development only: reach `tunelo run` on this computer. */
	| { readonly page: "local" }
	/** The machine's sessions and their board. */
	| { readonly page: "machine"; readonly machine: string }
	| { readonly page: "info"; readonly machine: string }
	/** "Tài khoản AI": the accounts each AI of the machine keeps. */
	| { readonly page: "accounts"; readonly machine: string }
	/** The machine's plain shells (tunelo 2.4.0+ with its terminal process); ?new=<folder> opens one more. */
	| { readonly page: "terminal"; readonly machine: string }
	| { readonly page: "session"; readonly machine: string; readonly threadId: string }
	/** The session opened in its AI's own CLI, in the machine's terminal. */
	| { readonly page: "session-terminal"; readonly machine: string; readonly threadId: string }
	/** The session's "Quan sát": the Live Map of its Claude Code session (view only); its old /office opens it too. ?at=<ms>&event=<id> point at a moment. */
	| { readonly page: "session-observe"; readonly machine: string; readonly threadId: string }
	/** The Live Map of one of the machine's Claude Code sessions by its own id (from the machine's list); ?at=<ms>&event=<id> as above. */
	| { readonly page: "observe-session"; readonly machine: string; readonly sessionId: string }
	/**
	 * "Hiệu quả": the machine's AI usage of one repository, `key` its
	 * canonical key ("host/path"), `local:<folder>` or `scratch`; "" for
	 * every repository (/ai/<machine>/usage, where a usage hint push opens).
	 */
	| { readonly page: "usage"; readonly machine: string; readonly key: string };

/**
 * Knowledge pages (ADR 0035), at /kb. A document's address /kb/d/<uuid> keeps
 * the UUID it had in the previous knowledge base; /kb/m/<chat>/<seq> is the
 * message a document was saved from.
 */
export type KbView =
	/** "Gần đây"; phones show it as Knowledge's first page. */
	| { readonly page: "recent" }
	/** The query is read from ?q=. */
	| { readonly page: "search" }
	| { readonly page: "pinned" }
	| { readonly page: "collections" }
	| { readonly page: "collection"; readonly id: string }
	| { readonly page: "library" }
	| { readonly page: "uploads" }
	| { readonly page: "trash" }
	| { readonly page: "doc"; readonly id: string }
	| { readonly page: "source"; readonly chatId: number; readonly seq: number };

export type Route =
	| { name: "home" }
	/** list: "/settings" itself, which phones show as the category list (desktop shows the tab). */
	| { name: "settings"; tab: SettingsTab; list?: boolean }
	/** topicId 0: the chat itself (or the default topic of a group with topics). */
	/** hookId: set for the "hook" panel only. */
	| { name: "chat"; chatId: number; topicId: number; panel: ChatPanel; hookId?: string }
	| { name: "invite"; token: string }
	/** userId 0: the list without a profile open. */
	| { name: "contacts"; userId: number }
	| { name: "moderation"; reportId: string | null; actions: boolean }
	/** The feedback users sent the assistant bot, in the moderation screen. */
	| { name: "feedback" }
	/** Operators' announcements through the assistant bot. */
	| { name: "announcements" }
	/** The moderation log, and one bot as the operators review it. */
	| { name: "moderationLog" }
	| { name: "moderationBot"; botId: number }
	| { name: "console"; view: ConsolePage }
	| { name: "machines"; view: MachinesView }
	| { name: "kb"; view: KbView }
	/** A bot deep link (/b/<username>?start=<param>); the start parameter is read from the query. */
	| { name: "bot"; username: string };

/** Tabs that exist before messaging ships (release R0). */
/** Routes shown in the settings frame (docs/settings-menu.md): Settings is the current place for all of them. */
const SETTINGS_FRAME: ReadonlySet<Route["name"]> = new Set(["settings", "console", "moderation", "feedback", "announcements", "moderationLog", "moderationBot"]);

export function inSettingsFrame(route: Route): boolean {
	return SETTINGS_FRAME.has(route.name);
}

const SETTINGS_TABS: readonly SettingsTab[] = ["profile", "privacy", "blocked", "notifications", "appearance", "shortcuts", "app", "account", "mcp", "assistant", "advisor", "bridge", "feedback"];

export const paths = {
	home: "/",
	settings: (tab: SettingsTab) => `/settings/${tab}`,
	/** The category list on phones; the profile tab elsewhere. */
	settingsList: "/settings",
	chat: (chatId: number) => `/c/${chatId}`,
	topic: (chatId: number, topicId: number) => `/c/${chatId}/t/${topicId}`,
	chatAdmin: (chatId: number) => `/c/${chatId}/admin`,
	banned: (chatId: number) => `/c/${chatId}/admin/banned`,
	hooks: (chatId: number) => `/c/${chatId}/admin/hooks`,
	hookNew: (chatId: number) => `/c/${chatId}/admin/hooks/new`,
	hook: (chatId: number, hookId: string) => `/c/${chatId}/admin/hooks/${hookId}`,
	contacts: (userId = 0) => (userId === 0 ? "/contacts" : `/contacts/${userId}`),
	/** The link the server hands out (…/join/<token>); "/+<token>" still opens. */
	invite: (token: string) => `/join/${token}`,
	console: () => "/console",
	consoleNew: () => "/console/new",
	consoleBot: (botId: number, tab: ConsoleTab = "profile") => (tab === "profile" ? `/console/${botId}` : `/console/${botId}/${tab}`),
	botLink: (username: string, startParam = "") => (startParam === "" ? `/b/${username}` : `/b/${username}?start=${encodeURIComponent(startParam)}`),
	moderation: (reportId?: string, actions = false) =>
		reportId === undefined ? "/moderation" : `/moderation/${encodeURIComponent(reportId)}${actions ? "/actions" : ""}`,
	feedback: () => "/moderation/feedback",
	announcements: () => "/moderation/announcements",
	moderationLog: () => "/moderation/log",
	moderationBot: (botId: number) => `/moderation/bots/${botId}`,
	machines: () => "/ai",
	machinesAdd: () => "/ai/add",
	machinesLocal: () => "/ai/local/setup",
	machine: (machine: string) => `/ai/${machine}`,
	machineInfo: (machine: string) => `/ai/${machine}/info`,
	machineAccounts: (machine: string) => `/ai/${machine}/accounts`,
	machineTerminal: (machine: string) => `/ai/${machine}/terminal`,
	machineSession: (machine: string, threadId: string) => `/ai/${machine}/s/${encodeURIComponent(threadId)}`,
	kb: () => "/kb",
	kbSearch: (query = "") => (query === "" ? "/kb/search" : `/kb/search?q=${encodeURIComponent(query)}`),
	kbPinned: () => "/kb/pinned",
	kbCollections: () => "/kb/collections",
	kbCollection: (id: string) => `/kb/c/${id}`,
	kbLibrary: () => "/kb/library",
	kbUploads: () => "/kb/uploads",
	kbTrash: () => "/kb/trash",
	/** A document; `anchor` jumps to one of its passages. */
	kbDoc: (id: string, anchor = "") => (anchor === "" ? `/kb/d/${id}` : `/kb/d/${id}#${encodeURIComponent(anchor)}`),
	kbSource: (chatId: number, seq: number) => `/kb/m/${chatId}/${seq}`,
	/** The sign-in card alone, for visitors (the header's "Đăng nhập"); signed in, it opens the chats. */
	login: "/login",
	privacy: "/privacy",
	terms: "/terms",
	/** How to delete the account; also the deletion URL given to app stores. */
	deleteAccount: "/delete-account",
} as const;

/** Public pages: open without signing in, outside the signed-in routes. */
export type LegalPage = "privacy" | "terms" | "delete-account";

const LEGAL_PAGES: Readonly<Record<string, LegalPage>> = {
	[paths.privacy]: "privacy",
	[paths.terms]: "terms",
	[paths.deleteAccount]: "delete-account",
};

/** The public page at `pathname` (a trailing slash allowed); null otherwise. */
export function matchLegal(pathname: string): LegalPage | null {
	const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
	return Object.hasOwn(LEGAL_PAGES, path) ? (LEGAL_PAGES[path] ?? null) : null;
}

/** Whether `pathname` is /login (a trailing slash allowed). */
export function matchSignIn(pathname: string): boolean {
	return pathname.replace(/\/+$/, "") === paths.login;
}

const ID = /^[1-9][0-9]{0,15}$/;
const INVITE = /^\/(?:join\/|\+)([A-Za-z0-9_-]{4,128})$/;
const REPORT_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Public hook ids: "hk_" and letters or digits. */
const HOOK_ID = /^hk_[A-Za-z0-9]{1,32}$/;
/** Bot usernames in deep links (any case; the server stores them lowercase). */
const BOT_USERNAME = /^[A-Za-z0-9_]{5,32}$/;
const CONSOLE_TABS: readonly ConsoleTab[] = ["token", "updates", "dead-letters", "stats", "commands", "mini-app"];
/** Thread ids of a machine's agent (UUIDs today; any opaque id of this shape). */
const THREAD_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** A Claude Code session id as Observatory takes it: 1 to 200 characters, no control characters. */
// eslint-disable-next-line no-control-regex -- the range is the control characters the machine refuses in a session id
const SESSION_ID = /^[^\u0000-\u001f\u007f]{1,200}$/;

function parseId(value: string | undefined): number | null {
	if (value === undefined || !ID.test(value)) return null;
	const id = Number(value);
	return Number.isSafeInteger(id) ? id : null;
}

function matchMessaging(path: string): Route | null {
	const invite = INVITE.exec(path);
	if (invite?.[1] !== undefined) return { name: "invite", token: invite[1] };
	const parts = path.split("/").slice(1);
	if (parts[0] === "contacts" && parts.length <= 2) {
		const userId = parts.length === 1 ? 0 : parseId(parts[1]);
		return userId === null ? null : { name: "contacts", userId };
	}
	if (parts[0] === "c") {
		const chatId = parseId(parts[1]);
		if (chatId === null) return null;
		if (parts.length === 2) return { name: "chat", chatId, topicId: 0, panel: "chat" };
		if (parts[2] === "admin") {
			if (parts.length === 3) return { name: "chat", chatId, topicId: 0, panel: "admin" };
			if (parts.length === 4 && parts[3] === "banned") return { name: "chat", chatId, topicId: 0, panel: "banned" };
			if (parts[3] === "hooks") {
				if (parts.length === 4) return { name: "chat", chatId, topicId: 0, panel: "hooks" };
				const hookId = parts[4] ?? "";
				if (parts.length === 5 && hookId === "new") return { name: "chat", chatId, topicId: 0, panel: "hook-new" };
				if (parts.length === 5 && HOOK_ID.test(hookId)) return { name: "chat", chatId, topicId: 0, panel: "hook", hookId };
			}
			return null;
		}
		const topicId = parseId(parts[3]);
		if (parts.length === 4 && parts[2] === "t" && topicId !== null) {
			return { name: "chat", chatId, topicId, panel: "chat" };
		}
		return null;
	}
	if (parts[0] === "b" && parts.length === 2) {
		const username = parts[1] ?? "";
		return BOT_USERNAME.test(username) ? { name: "bot", username } : null;
	}
	if (parts[0] === "console") {
		if (parts.length === 1) return { name: "console", view: { page: "list" } };
		if (parts.length === 2 && parts[1] === "new") return { name: "console", view: { page: "new" } };
		const botId = parseId(parts[1]);
		if (botId === null) return null;
		if (parts.length === 2) return { name: "console", view: { page: "bot", botId, tab: "profile" } };
		const tab = CONSOLE_TABS.find((candidate) => candidate === parts[2]);
		if (parts.length === 3 && tab !== undefined) return { name: "console", view: { page: "bot", botId, tab } };
		return null;
	}
	if (parts[0] === "kb") return matchKb(parts.slice(1));
	// AI Agent lives at /ai; /machines is where it was, still opened (and redirected by the screen).
	if (parts[0] === "ai" || parts[0] === "machines") return matchMachines(parts.slice(1));
	if (parts[0] === "moderation") {
		if (parts.length === 1) return { name: "moderation", reportId: null, actions: false };
		if (parts.length === 2 && parts[1] === "feedback") return { name: "feedback" };
		if (parts.length === 2 && parts[1] === "announcements") return { name: "announcements" };
		if (parts.length === 2 && parts[1] === "log") return { name: "moderationLog" };
		if (parts.length === 3 && parts[1] === "bots") {
			const botId = parseId(parts[2]);
			return botId === null ? null : { name: "moderationBot", botId };
		}
		const reportId = parts[1] === undefined ? "" : decodeURIComponent(parts[1]);
		if (!REPORT_ID.test(reportId)) return null;
		if (parts.length === 2) return { name: "moderation", reportId, actions: false };
		if (parts.length === 3 && parts[2] === "actions") return { name: "moderation", reportId, actions: true };
	}
	return null;
}

/** Documents and collections keep the UUIDs of the previous knowledge base. */
const KB_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KB_PAGES = { search: "search", pinned: "pinned", collections: "collections", library: "library", uploads: "uploads", trash: "trash" } as const;

function matchKb(parts: readonly string[]): Route | null {
	const route = (view: KbView): Route => ({ name: "kb", view });
	if (parts.length === 0) return route({ page: "recent" });
	const head = parts[0] ?? "";
	if (parts.length === 1 && Object.hasOwn(KB_PAGES, head)) return route({ page: KB_PAGES[head as keyof typeof KB_PAGES] });
	const id = parts[1] ?? "";
	if (parts.length === 2 && head === "d" && KB_UUID.test(id)) return route({ page: "doc", id: id.toLowerCase() });
	if (parts.length === 2 && head === "c" && KB_UUID.test(id)) return route({ page: "collection", id: id.toLowerCase() });
	if (parts.length === 3 && head === "m") {
		const chatId = parseId(parts[1]);
		const seq = parseId(parts[2]);
		if (chatId !== null && seq !== null) return route({ page: "source", chatId, seq });
	}
	return null;
}

function matchMachines(parts: readonly string[]): Route | null {
	const route = (view: MachinesView): Route => ({ name: "machines", view });
	if (parts.length === 0) return route({ page: "list" });
	if (parts.length === 1 && parts[0] === "add") return route({ page: "add" });
	if (parts.length === 1 && parts[0] === "need") return route({ page: "need" });
	if (parts.length === 1 && parts[0] === "contacts") return route({ page: "contacts" });
	if (parts.length === 1 && parts[0] === "machines") return route({ page: "machines" });
	const head = parts[0] ?? "";
	// The development machine exists only in development builds.
	const local = head === "local" && import.meta.env.DEV;
	if (local && parts.length === 2 && parts[1] === "setup") return route({ page: "local" });
	const machine = local ? "local" : parseId(head) === null ? null : head;
	if (machine === null) return null;
	if (parts.length === 1) return route({ page: "machine", machine });
	if (parts.length === 2 && parts[1] === "info") return route({ page: "info", machine });
	if (parts.length === 2 && parts[1] === "accounts") return route({ page: "accounts", machine });
	if (parts.length === 2 && parts[1] === "terminal") return route({ page: "terminal", machine });
	if (parts.length === 3 && parts[1] === "observe") {
		const sessionId = decodeURIComponent(parts[2] ?? "");
		return SESSION_ID.test(sessionId) ? route({ page: "observe-session", machine, sessionId }) : null;
	}
	// The third part: a thread id, or the repository key of the usage page (only a filter of the machine's own report).
	const threadId = parts[2] === undefined ? "" : decodeURIComponent(parts[2]);
	if (parts[1] === "usage") return route({ page: "usage", machine, key: threadId });
	if (parts[1] !== "s" || !THREAD_ID.test(threadId)) return null;
	if (parts.length === 3) return route({ page: "session", machine, threadId });
	if (parts.length === 4 && parts[3] === "terminal") return route({ page: "session-terminal", machine, threadId });
	// The office, which Observe replaced: its old links open Observe (the screen then replaces the address).
	if (parts.length === 4 && (parts[3] === "observe" || parts[3] === "office")) return route({ page: "session-observe", machine, threadId });
	return null;
}

/**
 * Maps a pathname to a route; null for unknown paths. Messaging routes exist
 * only when the messaging UI is on, so the R0 shell keeps its exact routes.
 */
export function matchRoute(pathname: string): Route | null {
	const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
	if (path === "/") return { name: "home" };
	if (path === "/settings") return { name: "settings", tab: "profile", list: true };
	if (path.startsWith("/settings/")) {
		const tab = path.slice("/settings/".length);
		const found = SETTINGS_TABS.find((candidate) => candidate === tab);
		return found === undefined ? null : { name: "settings", tab: found };
	}
	try {
		return matchMessaging(path);
	} catch {
		// decodeURIComponent throws on a malformed escape: treat as unknown.
		return null;
	}
}

/**
 * Where sign-in should come back to (the server's return_to): the page a
 * signed-out visitor opened, such as an invite link or a chat, when it is a
 * known route other than home; undefined otherwise. The server validates the
 * path again and keeps it across tabs, so the IdP may finish in another tab.
 */
export function returnPathFor(pathname: string, search = ""): string | undefined {
	const route = matchRoute(pathname);
	if (route === null || route.name === "home") return undefined;
	// A bot link carries its start parameter in the query, a machine's push the session to open.
	return (route.name === "bot" || route.name === "machines" || route.name === "kb") && search !== "" ? pathname + search : pathname;
}

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	window.addEventListener("popstate", listener);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("popstate", listener);
	};
}

/** Marks a history entry the app pushed itself: the entry before it is one of the app's pages. */
const IN_APP = { inApp: true } as const;

/** Whether the current entry was pushed by the app, so going back stays in the app. */
function cameFromApp(): boolean {
	const state: unknown = window.history.state;
	return typeof state === "object" && state !== null && "inApp" in state && state.inApp === true;
}

/** `path` may carry a query ("/b/x?start=1"); the same path and query is a no-op. A replace keeps the entry's mark. */
export function navigate(path: string, options: { replace?: boolean } = {}): void {
	if (path === window.location.pathname + window.location.search) return;
	if (options.replace) window.history.replaceState(cameFromApp() ? IN_APP : null, "", path);
	else window.history.pushState(IN_APP, "", path);
	for (const listener of listeners) listener();
}

/**
 * Back to the page this one was opened from, as the browser's Back does, when that page is the app's own;
 * `fallback` when the page was opened directly (a link, a bookmark, a push, a new tab).
 */
export function goBack(fallback: string): void {
	if (cameFromApp()) window.history.back();
	else navigate(fallback);
}

export function usePathname(): string {
	return useSyncExternalStore(subscribe, () => window.location.pathname);
}

/** The query ("?start=…"); re-renders when only the query changes. */
export function useSearch(): string {
	return useSyncExternalStore(subscribe, () => window.location.search);
}

interface LinkProps {
	to: string;
	className?: string;
	current?: boolean;
	"aria-label"?: string;
	/** An address for the element (tests, people pointing at it); never styling. */
	"data-id"?: string;
	title?: string;
	/** Runs on every click of the link, as it navigates (to close a menu it sits in). */
	onNavigate?: () => void;
	children: ReactNode;
}

/** Opens `to` in place on a plain click; modified clicks keep browser behaviour. */
export function followInApp(event: MouseEvent<HTMLAnchorElement>, to: string): void {
	if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
	event.preventDefault();
	navigate(to);
}

/**
 * A back link: a plain click goes back to the page this one was opened from (`goBack`), `fallback` when
 * opened directly; modified clicks keep browser behaviour on `fallback` (a new tab).
 */
export function BackLink({ fallback, className, label, children }: { fallback: string; className: string; label: string; children: ReactNode }) {
	"use no memo";
	const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
		if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		event.preventDefault();
		goBack(fallback);
	};
	return (
		<a href={fallback} className={className} aria-label={label} title={label} onClick={onClick}>
			{children}
		</a>
	);
}

/** In-app link: plain clicks navigate without a reload, modified clicks keep browser behaviour. */
export function Link({ to, className, current, title, onNavigate, children, ...rest }: LinkProps) {
	"use no memo";
	const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
		onNavigate?.();
		followInApp(event, to);
	};
	return (
		<a
			href={to}
			className={className}
			title={title}
			aria-current={current ? "page" : undefined}
			aria-label={rest["aria-label"]}
			data-id={rest["data-id"]}
			onClick={onClick}
		>
			{children}
		</a>
	);
}
