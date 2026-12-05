/**
 * Hands the items a look kept to the owner's Architecture menu
 * (`kb_arch_items_add`), in batches of at most ARCH_PUSH_BATCH. The reader
 * moves a source's position only once its items were taken, so an item never
 * gets lost between a look and the server: what failed is read again.
 */
import type { ArchItem } from "./arch-items.ts";
import type { ArchItemIn } from "./arch-remote.ts";

export const ARCH_PUSH_BATCH = 20;

/** What the server is sent for an item. Telegram has no social score of its own: 0. */
export function itemIn(it: ArchItem): ArchItemIn {
	return {
		itemKey: it.itemKey,
		kind: it.kind,
		title: it.title,
		summary: it.summary,
		primaryUrl: it.primaryUrl,
		sourceId: it.sourceId,
		socialScore: 0,
		score: Math.round(it.score * 100),
		seenAt: it.seenAt,
	};
}

/** Sends `items`; throws when one batch was not taken (the batches before it were). */
export async function pushArchItems(add: (items: readonly ArchItemIn[]) => Promise<void>, items: readonly ArchItem[]): Promise<void> {
	for (let i = 0; i < items.length; i += ARCH_PUSH_BATCH) await add(items.slice(i, i + ARCH_PUSH_BATCH).map(itemIn));
}
