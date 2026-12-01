// An open item the AI says it repeats is left out only when everything the
// run knows agrees; otherwise it is added.
import { expect, test } from "vitest";
import type { InboxMessage } from "../../src/chat-inbox/inbox-messages.ts";
import { withoutRepeats } from "../../src/reply-assistant/analysis-items.ts";
import type { AnalysisResult } from "../../src/reply-assistant/analysis-schema.ts";
import { type BeginOpenItem, type UnreadRange, beginOf } from "../../src/reply-assistant/reply-machine-api.ts";

const CREATED = Date.UTC(2026, 10, 30, 10) / 1000;
const old: BeginOpenItem = { id: 8, userId: 22, chatId: 7, text: "Gửi báo cáo", direction: "owner_owes", dueAt: Date.UTC(2026, 11, 1, 17) / 1000, createdAt: CREATED };
const message: InboxMessage = { seq: 3, topicId: 0, fromId: 22, from: "Lan", date: (CREATED - 60) * 1000, text: "gửi báo cáo nhé", media: "", skip: false };
type Found = AnalysisResult["open_items"][number];
const found: Found = { user_id: "22", text: "Gửi báo cáo cho Lan", direction: "owner_owes", due_at: "2026-12-01", existing_id: 8, source_seq: 3 };

interface Case {
	old?: Partial<BeginOpenItem>;
	found?: Partial<Found>;
	message?: Partial<InboxMessage>;
	fromSeq?: number;
	wasUnread?: UnreadRange;
	closed?: boolean;
}

function kept(c: Case): number {
	const item = { ...old, ...c.old };
	const begin = { ...beginOf({}), fromSeq: c.fromSeq ?? 3, wasUnread: c.wasUnread ?? { afterSeq: 0, beforeSeq: 0 }, [c.closed ? "closedItems" : "openItems"]: [item] };
	const result = { open_items: [{ ...found, ...c.found }] } as unknown as AnalysisResult;
	return withoutRepeats(begin, 7, [{ ...message, ...c.message }], result).open_items.length;
}

test.each<[string, Case]>([
	["an open one", {}],
	["a closed one", { closed: true }],
	["both without a due time", { old: { dueAt: 0 }, found: { due_at: undefined } }],
	["a message next to what was unread", { fromSeq: 9, wasUnread: { afterSeq: 3, beforeSeq: 6 } }],
	["a message just after what was unread", { fromSeq: 9, wasUnread: { afterSeq: 1, beforeSeq: 3 } }],
	["the due time with its hours", { found: { due_at: "2026-12-01T17:00:00Z" } }],
])("a repeat is left out: %s", (_what, c) => {
	expect(kept(c)).toBe(0);
});

test.each<[string, Case]>([
	["no id", { found: { existing_id: undefined } }],
	["an id the run was not given", { found: { existing_id: 9 } }],
	["no message", { found: { source_seq: undefined } }],
	["a message the run did not read", { found: { source_seq: 2 } }],
	["a recalled message", { message: { skip: true } }],
	["a message without a date", { message: { date: 0 } }],
	["a message sent when the item was made", { message: { date: CREATED * 1000 } }],
	["a later message", { message: { date: (CREATED + 60) * 1000 } }],
	["a message no stored analysis read", { fromSeq: 2 }],
	["a message left unread, which this run reads on", { fromSeq: 9, wasUnread: { afterSeq: 2, beforeSeq: 4 } }],
	["no stored analysis", { fromSeq: 0 }],
	["another chat's item", { old: { chatId: 8 } }],
	["another person's item", { old: { userId: 23 } }],
	["the other direction", { found: { direction: "they_owe" } }],
	["another due day", { found: { due_at: "2026-12-08" } }],
	["only the old one due", { found: { due_at: undefined } }],
	["only the new one due", { old: { dueAt: 0 } }],
	["a closed item and a later message", { closed: true, message: { date: (CREATED + 60) * 1000 } }],
])("anything else is added: %s", (_what, c) => {
	expect(kept(c)).toBe(1);
});
