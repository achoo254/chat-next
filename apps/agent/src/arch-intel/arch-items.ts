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
export const TITLE_MAX = 300;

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
}

/** The summary of an article: its first ~SUMMARY_MAX characters, cleaned, cut at a word when one is near. */
export function summaryOf(text: string): string {
	const flat = cleanText(text).replace(/\s+/g, " ");
	if ([...flat].length <= SUMMARY_MAX) return flat;
	const head = cut(flat, SUMMARY_MAX).slice(0, -1);
	const space = head.lastIndexOf(" ");
	return `${space > SUMMARY_MAX * 0.75 ? head.slice(0, space) : head}…`;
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
	add(itemKey: string, sourceId: number, seenAt: number, j: Judged): boolean {
		const k = `${itemKey}:${sourceId}`;
		if (this.items.has(k)) return false;
		this.items.set(k, { ...j, itemKey, sourceId, seenAt, title: cut(j.title, TITLE_MAX), summary: j.summary });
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
