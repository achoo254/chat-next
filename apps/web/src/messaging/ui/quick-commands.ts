// The composer's quick commands: a draft starting with /nho, /ghi, /nhatky
// or /thanhtich is a write to the user's Knowledge Base or Hành Trình, made
// by their machine (machines/quick-write.ts), and never a message: nothing
// of it may reach the chat, least of all a Telegram or Zalo chat. The
// commands are matched without their accents and case ("/Nhớ" is "/nho"),
// so a draft typed with a Vietnamese keyboard is caught too. A later line
// starting with a command blocks the send as well: the command has to come
// first, alone in the draft.

import type { Drafts } from "../data/drafts.ts";
import type { Ui } from "./ui-context.tsx";

export type QuickTarget ="memory" | "note" | "journal" | "achievement";

export interface QuickCommandInfo {
	/** As typed after "/", without accents. */
	readonly name: string;
	readonly target: QuickTarget;
}

export const QUICK_COMMANDS: readonly QuickCommandInfo[] = [
	{ name: "nho", target: "memory" },
	{ name: "ghi", target: "note" },
	{ name: "nhatky", target: "journal" },
	{ name: "thanhtich", target: "achievement" },
];

export interface QuickCommand {
	readonly target: QuickTarget;
	readonly text: string;
	/** The note's title (/ghi); "" for the others. */
	readonly title: string;
}

export type QuickParse =
	| { readonly kind: "none" }
	| { readonly kind: "command"; readonly command: QuickCommand }
	/** The command alone, or /ghi without "title: text". */
	| { readonly kind: "incomplete"; readonly target: QuickTarget }
	/** A line after the first starts with a command. */
	| { readonly kind: "misplaced" };

const NONE: QuickParse = { kind: "none" };

/** Lower case, without Vietnamese accents (đ as d). */
export function foldCommand(word: string): string {
	return word
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.replace(/[đĐ]/g, "d")
		.toLowerCase();
}

/**
 * The start of a line that may name a command: invisible characters and spaces, a slash (or the full-width one an
 * input method types), then one word of letters and maybe a second ("/nhật ký", "/thành tích" as a Vietnamese
 * keyboard spells them). Whatever follows the word (a space, ":", ",", "@bot") does not matter.
 */
const COMMAND_START = /^[\s\u200B-\u200D\u2060\uFEFF]*[/\uFF0F]\s*([\p{L}\p{M}]+)(?:([^\S\n]+)([\p{L}\p{M}]+))?/u;
/** What may stand between the command and its text: "/nho: …", "/nho, …", "/nho@bot …". */
const AFTER_COMMAND = /^(?:@\S*|[\s:,.;\-–—])*/u;

function commandNamed(word: string): QuickCommandInfo | undefined {
	const name = foldCommand(word);
	return QUICK_COMMANDS.find((c) => c.name === name);
}

/** The quick command a line starts with ("/nho …"), with the rest of the line; null for any other line. */
function lineCommand(line: string): { info: QuickCommandInfo; rest: string } | null {
	const match = COMMAND_START.exec(line);
	if (match === null) return null;
	const [whole, first = "", gap = "", second = ""] = match;
	const one = commandNamed(first);
	// The one-word name first: "/nho thử" is /nho with "thử", never a two-word name.
	const info = one ?? (second === "" ? undefined : commandNamed(first + second));
	if (info === undefined) return null;
	const after = one !== undefined ? line.slice(whole.length - gap.length - second.length) : line.slice(whole.length);
	return { info, rest: after.replace(AFTER_COMMAND, "") };
}

/** What a draft is to the quick commands. */
export function parseQuickCommand(draft: string): QuickParse {
	const lines = draft.replace(/^\s*\n/, "").split("\n");
	const [first = "", ...others] = lines;
	const head = lineCommand(first);
	if (head === null) return others.some((line) => lineCommand(line) !== null) ? { kind: "misplaced" } : NONE;
	const body = [head.rest, ...others].join("\n").trim();
	if (body === "") return { kind: "incomplete", target: head.info.target };
	if (head.info.target !== "note") return { kind: "command", command: { target: head.info.target, text: body, title: "" } };
	// /ghi title: text — the title is the first line up to its first colon, or the whole first line when more lines follow.
	const firstLine = head.rest.trim();
	const colon = firstLine.indexOf(":");
	if (colon > 0) {
		const title = firstLine.slice(0, colon).trim();
		const text = [firstLine.slice(colon + 1), ...others].join("\n").trim();
		if (title !== "" && text !== "") return { kind: "command", command: { target: "note", text, title } };
		return { kind: "incomplete", target: "note" };
	}
	const rest = others.join("\n").trim();
	if (firstLine !== "" && rest !== "") return { kind: "command", command: { target: "note", text: rest, title: firstLine } };
	return { kind: "incomplete", target: "note" };
}

/** The last quick write of a chat's composer, as its chip shows it. */
export interface QuickChip {
	readonly text: string;
	readonly link: string;
	readonly undoLink: string;
	/** Takes the write back on the machine; null when it cannot. */
	readonly undo: (() => Promise<boolean>) | null;
}

/**
 * Kept for the page's life, by chat and topic, outside the composer (which is built again for each chat): a write
 * that finishes after the user left the chat still shows its chip when they come back, and the same command sent
 * again after a failure carries the same request id, which the machine answers without writing twice.
 */
const chips = new Map<string, QuickChip>();
const requests = new Map<string, { readonly text: string; readonly id: string }>();

const place = (chatId: number, topicId: number) => `${chatId}:${topicId}`;

export function quickChipOf(chatId: number, topicId: number): QuickChip | null {
	return chips.get(place(chatId, topicId)) ?? null;
}

export function keepQuickChip(chatId: number, topicId: number, chip: QuickChip | null): void {
	if (chip === null) chips.delete(place(chatId, topicId));
	else chips.set(place(chatId, topicId), chip);
}

/** The request id of a command sent from this chat: the one of the last attempt when it was the same text. */
export function quickRequestId(chatId: number, topicId: number, text: string): string {
	const last = requests.get(place(chatId, topicId));
	if (last !== undefined && last.text === text) return last.id;
	const id = crypto.randomUUID();
	requests.set(place(chatId, topicId), { text, id });
	return id;
}

/** The machine answered for sure (written or refused): the next command is a new request. */
export function settleQuickRequest(chatId: number, topicId: number): void {
	requests.delete(place(chatId, topicId));
}

let nextFill = 0;

/**
 * Puts a quick command in the chat's composer (the message menu's «Lưu vào trí nhớ», «Ghi nhật ký»): the draft of
 * that chat and topic becomes `text`, an edit in progress ends, and a composer showing that chat takes it at once.
 * Nothing is written until the user sends it.
 */
export function putQuickCommand(drafts: Pick<Drafts, "set">, ui: Pick<Ui, "intents" | "composerFill">, chatId: number, topicId: number, text: string): void {
	drafts.set(chatId, text, topicId);
	const intent = ui.intents.cell(chatId);
	if (intent.get() !== null) intent.set(null);
	// Negative: apart from the AI panel's fills.
	nextFill -= 1;
	ui.composerFill.set({ id: nextFill, chatId, topicId });
}

/** The commands a "/…" token typed so far may become (the AI panel's /ai among them), in menu order. */
export function quickMatches(query: string): readonly string[] {
	const q = foldCommand(query);
	return ["ai", ...QUICK_COMMANDS.map((c) => c.name)].filter((name) => name.startsWith(q));
}
