// What the owner can set for the AI session of a chat on one machine (Settings › Trợ lý AI), and how it reads in words.
// The machine decides what really applies (tunelo's chat-access/effective-access.ts); this only decides what is offered,
// by the same rules, so no level is shown that the machine would not keep.
import { ChatAccessAction, type ChatAccessChat, type ChatAccessSettings, type ChatAccessState, ChatAccessScope } from "@achoo254/chat-proto/remote/remote";
import { inFolder } from "../../machines/projects-view.ts";

export type AccessScope = "chat-only" | "folders" | "machine";
export type AccessAction = "read-only" | "ask" | "free";

export const SCOPE_ORDER: readonly AccessScope[] = ["chat-only", "folders", "machine"];
export const ACTION_ORDER: readonly AccessAction[] = ["read-only", "ask", "free"];

const SCOPE_WIRE: Record<AccessScope, ChatAccessScope> = {
	"chat-only": ChatAccessScope.CHAT_ONLY,
	folders: ChatAccessScope.FOLDERS,
	machine: ChatAccessScope.MACHINE,
};
const ACTION_WIRE: Record<AccessAction, ChatAccessAction> = {
	"read-only": ChatAccessAction.READ_ONLY,
	ask: ChatAccessAction.ASK,
	free: ChatAccessAction.FREE,
};

export const scopeOf = (wire: ChatAccessScope): AccessScope => SCOPE_ORDER.find((s) => SCOPE_WIRE[s] === wire) ?? "chat-only";
export const actionOf = (wire: ChatAccessAction): AccessAction => ACTION_ORDER.find((a) => ACTION_WIRE[a] === wire) ?? "read-only";

/** What the owner edits: the lists are one entry per line. */
export interface AccessDraft {
	readonly scope: AccessScope;
	readonly action: AccessAction;
	readonly folders: string;
	readonly mcp: string;
	readonly blocked: string;
}

export function draftOf(settings: ChatAccessSettings | undefined): AccessDraft {
	return {
		scope: scopeOf(settings?.scope ?? ChatAccessScope.FOLDERS),
		action: actionOf(settings?.action ?? ChatAccessAction.ASK),
		folders: (settings?.folders ?? []).join("\n"),
		mcp: (settings?.mcp ?? []).join("\n"),
		blocked: (settings?.blockedFolders ?? []).join("\n"),
	};
}

const lines = (text: string): string[] => [...new Set(text.split("\n").map((line) => line.trim()).filter((line) => line !== ""))];
const ABSOLUTE = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;

/** Folders that are not absolute paths: the machine would drop them, so the form says so instead. */
export const relativeFolders = (text: string): string[] => lines(text).filter((line) => !ABSOLUTE.test(line));

/** The body of ChatAccessSet for a draft. */
export function settingsOf(draft: AccessDraft): { scope: ChatAccessScope; action: ChatAccessAction; folders: string[]; mcp: string[]; blockedFolders: string[] } {
	return {
		scope: SCOPE_WIRE[draft.scope],
		action: ACTION_WIRE[draft.action],
		folders: lines(draft.folders).filter((line) => ABSOLUTE.test(line)),
		mcp: lines(draft.mcp),
		blockedFolders: lines(draft.blocked).filter((line) => ABSOLUTE.test(line)),
	};
}

/** Levels at least one AI program of the machine can keep; the rest are not offered. */
export function offered(state: ChatAccessState): { scopes: readonly AccessScope[]; actions: readonly AccessAction[] } {
	const scopes = new Set(state.providers.flatMap((p) => p.scopes.map(scopeOf)));
	const actions = new Set(state.providers.flatMap((p) => p.actions.map(actionOf)));
	return { scopes: SCOPE_ORDER.filter((s) => scopes.has(s)), actions: ACTION_ORDER.filter((a) => actions.has(a)) };
}

/** Never asking goes only with the whole machine, and on a Mac only once a system sandbox can fence commands in. */
export function freeAllowed(state: ChatAccessState, scope: AccessScope): boolean {
	return scope === "machine" && (state.platform !== "darwin" || state.sandboxAvailable);
}

/**
 * Whether the system fences every command of a session that never asks out of the secret and closed folders (macOS
 * sandbox); the chosen folders are a check of the paths a call names either way.
 */
export const fenceIsAbsolute = (state: ChatAccessState): boolean => state.sandboxAvailable;

/** What really applies on the machine for a setting: never asking falls back to asking where it is not allowed. */
export function appliedAction(state: ChatAccessState, scope: AccessScope, action: AccessAction): AccessAction {
	return action === "free" && !freeAllowed(state, scope) ? "ask" : action;
}

/** What applies to a chat whose new messages the machine pushes into its session: never asking is not allowed there. */
export const appliedWhilePushing = (action: AccessAction, pushing: boolean): AccessAction => (pushing && action === "free" ? "ask" : action);

export const unchanged = (a: AccessDraft, b: AccessDraft): boolean => a.scope === b.scope && a.action === b.action && a.folders === b.folders && a.mcp === b.mcp && a.blocked === b.blocked;

/** One chat's own access as the form edits it: an undefined level or list follows the machine. */
export interface ChatOwn {
	readonly scope?: AccessScope;
	readonly action?: AccessAction;
	readonly folders?: readonly string[];
	readonly mcp?: readonly string[];
}

const narrower = <T extends string>(order: readonly T[], a: T, b: T | undefined): T => (b !== undefined && order.indexOf(b) < order.indexOf(a) ? b : a);

/** The chat's own access on the machine; null when it follows the machine. */
export function chatOwnOf(state: ChatAccessState, chatId: number): ChatOwn | null {
	const wire = state.chats.find((c) => c.chatId === BigInt(chatId));
	if (wire === undefined) return null;
	return {
		...(wire.scope === ChatAccessScope.UNSPECIFIED ? {} : { scope: scopeOf(wire.scope) }),
		...(wire.action === ChatAccessAction.UNSPECIFIED ? {} : { action: actionOf(wire.action) }),
		...(wire.narrowFolders ? { folders: wire.folders } : {}),
		...(wire.narrowMcp ? { mcp: wire.mcp } : {}),
	};
}

/** What one chat's session gets on the machine, by the machine's rules: the chat only ever narrows the machine. */
export interface ChatApplied {
	readonly scope: AccessScope;
	readonly action: AccessAction;
	/** Folders a session may use when the scope is folders. */
	readonly folders: readonly string[];
	readonly mcp: readonly string[];
	/** The chat has access of its own. */
	readonly own: boolean;
}

export function chatApplied(state: ChatAccessState, chatId: number, pushing: boolean): ChatApplied | null {
	const settings = state.settings;
	if (settings === undefined) return null;
	const own = chatOwnOf(state, chatId);
	const scope = narrower(SCOPE_ORDER, scopeOf(settings.scope), own?.scope);
	const action = appliedWhilePushing(appliedAction(state, scope, narrower(ACTION_ORDER, actionOf(settings.action), own?.action)), pushing);
	const folders = scope !== "folders" ? [] : (own?.folders ?? settings.folders).filter((dir) => settings.folders.some((allowed) => inFolder(dir, allowed)));
	const machineMcp = scope === "chat-only" || action === "read-only" ? [] : settings.mcp;
	const mcp = own?.mcp === undefined ? [...machineMcp] : machineMcp.filter((name) => own.mcp?.includes(name));
	return { scope, action, folders, mcp, own: own !== null };
}

/** Levels a chat can pick: narrower than what the machine gives it, and kept by one of its AI programs. */
export function chatChoices(state: ChatAccessState, scope: AccessScope): { scopes: AccessScope[]; actions: AccessAction[]; machineScope: AccessScope; machineAction: AccessAction } {
	const { scopes, actions } = offered(state);
	const machineScope = scopeOf(state.settings?.scope ?? ChatAccessScope.CHAT_ONLY);
	const machineAction = appliedAction(state, scope, actionOf(state.settings?.action ?? ChatAccessAction.READ_ONLY));
	return {
		scopes: scopes.filter((s) => SCOPE_ORDER.indexOf(s) < SCOPE_ORDER.indexOf(machineScope)),
		actions: actions.filter((a) => ACTION_ORDER.indexOf(a) < ACTION_ORDER.indexOf(machineAction)),
		machineScope,
		machineAction,
	};
}

/** The ChatAccessSet body for one chat; one that narrows nothing goes back to the machine's setting. */
export function chatBody(chatId: number, own: ChatOwn): { chat: Omit<ChatAccessChat, "$typeName"> } {
	return {
		chat: {
			chatId: BigInt(chatId),
			scope: own.scope === undefined ? ChatAccessScope.UNSPECIFIED : SCOPE_WIRE[own.scope],
			action: own.action === undefined ? ChatAccessAction.UNSPECIFIED : ACTION_WIRE[own.action],
			narrowFolders: own.folders !== undefined,
			folders: [...(own.folders ?? [])],
			narrowMcp: own.mcp !== undefined,
			mcp: [...(own.mcp ?? [])],
		},
	};
}
