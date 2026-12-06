/**
 * The items one look of the Architecture reader keeps, merged in memory: an
 * article is fetched and weighed once per look however many sources carry it
 * (`judged`), and each source names it once. The server merges across looks
 * and sources by item_key (one item, «2 nguồn»), so nothing is kept on disk.
 */
import type { ArchKind } from "./arch-score.ts";
import { cleanText, cut } from "./arch-text.ts";

/** Longest summary sent: the article's first words. */
export const SUMMARY_MAX = 400;
/** Longest title Chat keeps (kb_arch_items_add). */
export const TITLE_MAX = 200;
/** Longest title made of a text's first words, when the item has no title of its own. */
const FALLBACK_TITLE_WORDS = 80;
/** The title of an item with neither a title nor words to make one of. */
export const UNTITLED = "Bài không có tiêu đề";

/** What a look made of one article or post (kept or not), by item key. */
export interface Judged {
	kept: boolean;
	kind: ArchKind;
	/** 0–1. */
	score: number;
	title: string;
	summary: string;
	/** The canonical URL of the article; "" for a post without one. */
	primaryUrl: string;
}

export interface ArchItem extends Judged {
	itemKey: string;
	sourceId: number;
	/** Unix ms. */
	seenAt: number;
	/** The network's own count for the post that carried it (points, likes…); 0 for Telegram. */
	socialScore: number;
}

/** The summary of an article: its first ~SUMMARY_MAX characters, cleaned, cut at a word when one is near. */
export function summaryOf(text: string): string {
	return cutAtWord(cleanText(text).replace(/\s+/g, " "), SUMMARY_MAX);
}

/** Cut at a word when one is near the end, with an ellipsis when cut. */
function cutAtWord(flat: string, max: number): string {
	if ([...flat].length <= max) return flat;
	const head = cut(flat, max).slice(0, -1);
	const space = head.lastIndexOf(" ");
	return `${space > max * 0.75 ? head.slice(0, space) : head}…`;
}

/**
 * An item's title as Chat takes it: one line of at most TITLE_MAX characters; when the article or post gave
 * none (a post of links only, an article that could not be fetched), the first words of `text`, else UNTITLED.
 */
export function titleOf(title: string, text: string): string {
	const line = (v: string) => cleanText(v).replace(/\s+/g, " ").trim();
	const own = line(title);
	if (own !== "") return cutAtWord(own, TITLE_MAX);
	const words = line(text);
	return words !== "" ? cutAtWord(words, FALLBACK_TITLE_WORDS) : UNTITLED;
}

export class ArchLook {
	private readonly judged = new Map<string, Judged>();
	private readonly items = new Map<string, ArchItem>();

	/** What this look already made of the item, if anything. */
	judgedOf(itemKey: string): Judged | undefined {
		return this.judged.get(itemKey);
	}

	remember(itemKey: string, j: Judged): void {
		this.judged.set(itemKey, j);
	}

	/** Keeps an item once per source; false when this source already named it this look. */
	add(itemKey: string, sourceId: number, seenAt: number, j: Judged, socialScore = 0): boolean {
		const k = `${itemKey}:${sourceId}`;
		if (this.items.has(k)) return false;
		const social = Number.isFinite(socialScore) ? Math.min(1_000_000_000, Math.max(0, Math.round(socialScore))) : 0;
		this.items.set(k, { ...j, itemKey, sourceId, seenAt, socialScore: social, title: titleOf(j.title, j.summary), summary: j.summary });
		return true;
	}

	/** The items kept for one source, in the order kept. */
	of(sourceId: number): ArchItem[] {
		return [...this.items.values()].filter((it) => it.sourceId === sourceId);
	}

	/** Every item kept this look. */
	all(): ArchItem[] {
		return [...this.items.values()];
	}
}
