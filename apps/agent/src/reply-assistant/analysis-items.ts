// Open items the AI says it repeats (existing_id): left out when what the
// run knows agrees, so the owner is not reminded twice of one request. The
// id only ever keeps an item from being added; it never changes the old one.
// Whenever anything does not agree or is not known, the item is added: one
// too many is closed with a tap, a lost one is never seen.
import type { InboxMessage } from "../chat-inbox/inbox-messages.ts";
import type { AnalysisResult } from "./analysis-schema.ts";
import { type BeginAnalysis, inUnread } from "./reply-machine-api.ts";

type FoundItem = AnalysisResult["open_items"][number];

/** The UTC day of Unix milliseconds; "" for none. */
function day(ms: number): string {
	return ms > 0 ? new Date(ms).toISOString().slice(0, 10) : "";
}

/**
 * `result` without the items that repeat one handed to the run, open or
 * closed: of this chat, the same person, direction and UTC due day, asked
 * for by a message the run read, sent before the old item was made and
 * already read by a stored analysis. A message that came while the earlier
 * run went on, or was synced late, was read by none; neither was one left
 * unread that this run reads on.
 */
export function withoutRepeats(begin: BeginAnalysis, chatId: number, messages: readonly InboxMessage[], result: AnalysisResult): AnalysisResult {
	const known = new Map([...begin.openItems, ...begin.closedItems].filter((item) => item.id > 0).map((item) => [item.id, item]));
	const repeats = (found: FoundItem): boolean => {
		const old = known.get(found.existing_id ?? 0);
		const asked = messages.find((m) => m.seq === found.source_seq && !m.skip);
		if (old === undefined || asked === undefined) return false;
		return (
			old.chatId === chatId &&
			String(old.userId) === found.user_id &&
			old.direction === found.direction &&
			day(old.dueAt * 1000) === day(found.due_at === undefined ? 0 : Date.parse(found.due_at)) &&
			asked.date > 0 &&
			asked.date < old.createdAt * 1000 &&
			asked.seq <= begin.fromSeq &&
			!inUnread(begin.wasUnread, asked.seq)
		);
	};
	return { ...result, open_items: result.open_items.filter((found) => !repeats(found)) };
}
