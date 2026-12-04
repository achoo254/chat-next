// What the owner can set for the AI session of a chat on one machine (Settings › Trợ lý AI), and how it reads in words.
// The machine decides what really applies (tunelo's chat-access/effective-access.ts); this only decides what is offered,
// by the same rules, so no level is shown that the machine would not keep.
import { ChatAccessAction, type ChatAccessSettings, type ChatAccessState, ChatAccessScope } from "@achoo254/chat-proto/remote/remote";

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

/** Whether the system can fence a command to the chosen folders; without it the fence is a check of the paths a call names. */
export const fenceIsAbsolute = (state: ChatAccessState): boolean => state.sandboxAvailable;

/** What really applies on the machine for a setting: never asking falls back to asking where it is not allowed. */
export function appliedAction(state: ChatAccessState, scope: AccessScope, action: AccessAction): AccessAction {
	return action === "free" && !freeAllowed(state, scope) ? "ask" : action;
}

/** What applies to a chat whose new messages the machine pushes into its session: never asking is not allowed there. */
export const appliedWhilePushing = (action: AccessAction, pushing: boolean): AccessAction => (pushing && action === "free" ? "ask" : action);

export const unchanged = (a: AccessDraft, b: AccessDraft): boolean => a.scope === b.scope && a.action === b.action && a.folders === b.folders && a.mcp === b.mcp && a.blocked === b.blocked;
