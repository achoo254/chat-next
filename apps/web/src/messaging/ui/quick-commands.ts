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

/** The quick command a line starts with ("/nho …"), with the rest of the line; null for any other line. */
function lineCommand(line: string): { info: QuickCommandInfo; rest: string } | null {
	const match = /^\s*\/(\S+)/u.exec(line);
	if (match === null) return null;
	const word = foldCommand(match[1] ?? "");
	// "/nho@somebot" is still the command: it must not slip out to a bot as a message.
	const name = word.split("@")[0] ?? "";
	const info = QUICK_COMMANDS.find((c) => c.name === name);
	return info === undefined ? null : { info, rest: line.slice(match[0].length) };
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
