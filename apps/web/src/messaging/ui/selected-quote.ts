// The part of a message selected with the mouse, as a reply quotes it (Telegram's
// "Quote & Reply"): found again in the message's own text, since the server keeps
// a quote only when the message holds exactly that text.
import { REPLY_QUOTE_MAX, type ReplyQuote } from "@achoo254/chat-core";

/** What is selected inside one message: the text, and the text the row shows before it. */
export interface PickedText {
	readonly text: string;
	readonly before: string;
}

const NOTHING: PickedText = { text: "", before: "" };

/** The text selected inside the message row `itemKey`; empty when none (or it runs outside it). */
export function selectedTextIn(itemKey: string): PickedText {
	const selection = window.getSelection();
	if (selection === null || selection.isCollapsed || selection.rangeCount === 0) return NOTHING;
	const row = document.querySelector(`.messages [data-key="${itemKey}"]`);
	if (row === null || !row.contains(selection.anchorNode) || !row.contains(selection.focusNode)) return NOTHING;
	const selected = selection.toString();
	const range = selection.getRangeAt(0);
	const lead = document.createRange();
	lead.selectNodeContents(row);
	lead.setEnd(range.startContainer, range.startOffset);
	return { text: selected.trim(), before: lead.toString() + selected.slice(0, selected.length - selected.trimStart().length) };
}

/** How many characters `a` and `b` share at their ends. */
function sharedEnd(a: string, b: string): number {
	let n = 0;
	while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
	return n;
}

/** The first `max` units of `text`, never half of a surrogate pair. */
function cut(text: string, max: number): string {
	if (text.length <= max) return text;
	const last = text.charCodeAt(max - 1);
	return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max).trimEnd();
}

/**
 * The quote for what was picked from a message saying `message`, or null when
 * its text does not hold that (the sender's name or a file name was selected).
 * Text the message repeats is told apart by what stands before it.
 */
export function quoteFrom(message: string, picked: PickedText): ReplyQuote | null {
	const text = cut(picked.text, REPLY_QUOTE_MAX);
	if (text === "") return null;
	let best = -1;
	let shared = -1;
	for (let at = message.indexOf(text); at !== -1; at = message.indexOf(text, at + 1)) {
		const n = sharedEnd(message.slice(0, at), picked.before);
		if (n > shared) {
			best = at;
			shared = n;
		}
	}
	return best === -1 ? null : { text, offset: best };
}
