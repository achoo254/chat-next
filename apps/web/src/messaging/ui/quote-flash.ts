// The quoted part a click on a reply's quote lands on, highlighted inside the original
// message for as long as the row's own band shows (focus-flash.ts). A CSS custom highlight
// paints it, so nothing is added to the text React rendered; a browser without the API
// shows the band alone.
import type { ReplyQuote } from "@achoo254/chat-core";
import { FLASH_MS } from "./focus-flash.ts";

/** The name styles paint (messaging.css, ::highlight). */
const NAME = "quoted-part";

let timer: number | undefined;

const solid = (text: string): string => text.replace(/\s+/g, "");

/**
 * Where the quoted part of a message saying `message` stands in its row, or null when the
 * row does not show it. Spaces are left out of the match: the row drops line breaks around
 * code blocks. Text the message repeats is told apart by the quote's offset.
 */
export function quoteRange(row: HTMLElement, message: string, quote: ReplyQuote): Range | null {
	const needle = solid(quote.text);
	if (needle === "") return null;
	let shown = "";
	const places: { node: Text; at: number }[] = [];
	const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
	while (walker.nextNode()) {
		const node = walker.currentNode;
		if (!(node instanceof Text) || node.parentElement?.closest(".bubble p, .bubble pre") == null || node.parentElement.closest(".stamp, .reply") !== null) continue;
		for (let at = 0; at < node.data.length; at++) {
			const unit = node.data.charAt(at);
			if (solid(unit) === "") continue;
			shown += unit;
			places.push({ node, at });
		}
	}
	const expected = solid(message.slice(0, quote.offset)).length;
	let best = -1;
	for (let at = shown.indexOf(needle); at !== -1; at = shown.indexOf(needle, at + 1)) {
		if (best === -1 || Math.abs(at - expected) < Math.abs(best - expected)) best = at;
	}
	const first = places[best];
	const last = places[best + needle.length - 1];
	if (first === undefined || last === undefined) return null;
	const range = document.createRange();
	range.setStart(first.node, first.at);
	range.setEnd(last.node, last.at + 1);
	return range;
}

/** Ends the highlight of an earlier jump. */
export function clearQuoteFlash(): void {
	window.clearTimeout(timer);
	if (typeof CSS !== "undefined" && "highlights" in CSS) CSS.highlights.delete(NAME);
}

/** Highlights the quoted part in the row; returns where it is, or null when nothing was highlighted. */
export function flashQuote(row: HTMLElement, message: string, quote: ReplyQuote): Range | null {
	clearQuoteFlash();
	if (typeof CSS === "undefined" || !("highlights" in CSS)) return null;
	const range = quoteRange(row, message, quote);
	if (range === null) return null;
	CSS.highlights.set(NAME, new Highlight(range));
	timer = window.setTimeout(clearQuoteFlash, FLASH_MS);
	return range;
}
