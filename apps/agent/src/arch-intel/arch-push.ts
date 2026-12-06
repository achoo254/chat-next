/**
 * Hands the items a look kept to the owner's Architecture menu
 * (`kb_arch_items_add`), in batches of at most ARCH_PUSH_BATCH. The reader
 * moves a source's position only once its items were taken, so an item never
 * gets lost between a look and the server: what failed is read again.
 *
 * Chat refuses a whole batch when one item breaks its rules, so an item that
 * can never be taken would hold its source back forever. Items are checked
 * here with Chat's own rules first and left out when they break one; an item
 * Chat still names as invalid («item N: …») is left out and the rest sent
 * again.
 */
import type { ArchItem } from "./arch-items.ts";
import { archOpId, type ArchItemIn } from "./arch-remote.ts";

export const ARCH_PUSH_BATCH = 20;

/** Chat's bounds of an item (server/internal/kb/arch_items.go). */
const KEY_MIN = 8;
const KEY_MAX = 64;
const TITLE_MAX = 200;
const SUMMARY_MAX = 1500;
const URL_MAX = 2048;
const HOST_MAX = 253;
const SOCIAL_MAX = 1_000_000_000;
const KINDS = new Set(["pattern", "release", "case_study", "discussion"]);

/** What the server is sent for an item (a Telegram post has no social score of its own: 0). */
export function itemIn(it: ArchItem): ArchItemIn {
	return {
		itemKey: it.itemKey,
		kind: it.kind,
		title: it.title,
		summary: it.summary,
		primaryUrl: it.primaryUrl,
		sourceId: it.sourceId,
		socialScore: it.socialScore,
		score: Math.round(it.score * 100),
		seenAt: it.seenAt,
	};
}

const runes = (v: string): number => [...v].length;

/** Why Chat would refuse the item; undefined when it would take it. */
export function archItemProblem(it: ArchItemIn): string | undefined {
	const key = it.itemKey.trim();
	if (runes(key) < KEY_MIN || runes(key) > KEY_MAX || /\p{Cc}/u.test(key)) return "item_key";
	if (!KINDS.has(it.kind)) return "kind";
	const title = it.title.trim();
	if (title === "" || runes(title) > TITLE_MAX || /\p{Cc}/u.test(title)) return "title";
	const summary = it.summary.trim();
	if (summary === "" || runes(summary) > SUMMARY_MAX) return "summary";
	const url = it.primaryUrl.trim();
	if (url !== "") {
		if (url.length > URL_MAX || /\s/.test(url)) return "primary_url";
		let u: URL;
		try {
			u = new URL(url);
		} catch {
			return "primary_url";
		}
		if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username !== "" || u.password !== "" || u.hostname === "" || u.hostname.length > HOST_MAX) return "primary_url";
	}
	if (!Number.isSafeInteger(it.sourceId) || it.sourceId <= 0) return "source_id";
	if (!Number.isInteger(it.socialScore) || it.socialScore < 0 || it.socialScore > SOCIAL_MAX) return "social_score";
	if (!Number.isInteger(it.score) || it.score < 0 || it.score > 100) return "score";
	if (!Number.isFinite(it.seenAt) || it.seenAt < 1000) return "seen_at";
	return undefined;
}

/** The item (0-based) a refusal of Chat names as invalid, if any. */
function invalidItemOf(err: unknown, count: number): number | undefined {
	const text = err instanceof Error ? err.message : "";
	if (!/\b(kb_invalid|invalid_arguments)\b/.test(text)) return undefined;
	const m = /\bitem (\d{1,3}):/.exec(text);
	const n = m ? Number(m[1]) : 0;
	return n >= 1 && n <= count ? n - 1 : undefined;
}

/**
 * Sends `items`, leaving out (through `dropped`) those Chat refuses for good; throws when one batch was not
 * taken for another reason (the batches before it were).
 */
export async function pushArchItems(
	add: (items: readonly ArchItemIn[], opId: string) => Promise<void>,
	items: readonly ArchItem[],
	dropped: (item: ArchItemIn, why: string) => void = () => {},
): Promise<void> {
	const valid = items.map(itemIn).filter((it) => {
		const why = archItemProblem(it);
		if (why !== undefined) dropped(it, why);
		return why === undefined;
	});
	for (let i = 0; i < valid.length; i += ARCH_PUSH_BATCH) {
		let batch = valid.slice(i, i + ARCH_PUSH_BATCH);
		while (batch.length > 0) {
			try {
				await add(batch, archOpId("items"));
				break;
			} catch (err) {
				const bad = invalidItemOf(err, batch.length);
				if (bad === undefined) throw err;
				const item = batch[bad];
				if (item !== undefined) dropped(item, "refused");
				batch = batch.filter((_, k) => k !== bad);
			}
		}
	}
}
