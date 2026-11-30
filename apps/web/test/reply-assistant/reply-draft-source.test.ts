// A reply analysis's draft is remembered only while the composer holds it:
// emptied or replaced, it is forgotten; sent, it is recorded with the message
// it became. Each topic and each user's drafts are apart.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Drafts } from "../../src/messaging/data/drafts.ts";
import { draftIn, followDraft, forgetDraft, type DraftDeps, type DraftSource, type SentMessage } from "../../src/messaging/data/reply-draft-source.ts";
import { putInComposer } from "../../src/messaging/ui/ai-panel.tsx";
import { Cell, ComposerIntents, type ComposerFill, type Ui } from "../../src/messaging/ui/ui-context.tsx";

const record = vi.hoisted(() => vi.fn<(deps: DraftDeps, source: DraftSource, sent: SentMessage) => Promise<void>>(() => Promise.resolve()));
vi.mock("../../src/messaging/data/reply-outcome.ts", async (original) => ({ ...(await original<object>()), recordSentDraft: record }));

const CHAT = 7;
const TEXT = "Dạ em gửi chiều nay ạ";

let drafts: Drafts;

function follow(topicId = 0, text = TEXT, analysisId = 5): DraftSource {
	const source = { chatId: CHAT, topicId, analysisId, draftIndex: 0, text };
	drafts.set(CHAT, text, topicId);
	followDraft({ drafts, store: { dialog: () => undefined } } as unknown as DraftDeps, source);
	return source;
}

beforeEach(() => {
	record.mockClear();
	drafts = new Drafts(1, null);
});

afterEach(() => {
	for (const topic of [0, 3]) forgetDraft(drafts, CHAT, topic);
});

/** Lets a recording that should not happen begin. */
async function settle(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 20));
}

describe("followDraft", () => {
	it("records an edited draft that was sent, once", async () => {
		const source = follow();
		drafts.set(CHAT, `${TEXT} nhé`);
		drafts.set(CHAT, "", 0, `${TEXT} nhé`);
		expect(draftIn(drafts, CHAT, 0)).toBeNull();
		drafts.set(CHAT, "Tin khác");
		drafts.set(CHAT, "", 0, "Tin khác");
		await vi.waitFor(() => expect(record).toHaveBeenCalled());
		await settle();
		expect(record).toHaveBeenCalledTimes(1);
		expect(record.mock.calls[0]?.[1]).toBe(source);
		expect(record.mock.calls[0]?.[2]).toMatchObject({ text: `${TEXT} nhé` });
		expect(record.mock.calls[0]?.[2].signal.aborted).toBe(false);
	});

	it("forgets a draft that was cleared, or whose text another took the place of", async () => {
		follow();
		drafts.set(CHAT, "");
		drafts.set(CHAT, "Tin khác");
		drafts.set(CHAT, "", 0, "Tin khác");

		follow();
		// Pasted over it; even a shared first word is not the draft.
		drafts.set(CHAT, "Dạ mai họp lúc 9 giờ");
		expect(draftIn(drafts, CHAT, 0)).toBeNull();
		drafts.set(CHAT, "", 0, "Dạ mai họp lúc 9 giờ");
		await settle();
		expect(record).not.toHaveBeenCalled();
	});

	it("keeps a draft that is cut short, added to or edited in places", () => {
		follow();
		for (const text of ["Dạ em gửi chiều nay", "Dạ", "Dạ sáng mai em gửi", "Anh ơi, Dạ sáng mai em gửi"]) {
			drafts.set(CHAT, text);
			expect(draftIn(drafts, CHAT, 0), text).not.toBeNull();
		}
	});

	it("forgets the draft when the AI's answer goes into the composer, however alike", async () => {
		follow();
		const ui = { intents: new ComposerIntents(), composerFill: new Cell<ComposerFill | null>(null) } as unknown as Ui;
		putInComposer(drafts, ui, { chatId: CHAT, topicId: 0, replyToSeq: 0 }, `${TEXT}, MR đã xong`);
		expect(draftIn(drafts, CHAT, 0)).toBeNull();
		drafts.set(CHAT, "", 0, `${TEXT}, MR đã xong`);
		await settle();
		expect(record).not.toHaveBeenCalled();
	});

	it("has the draft again when the message did not go out", async () => {
		const source = follow();
		drafts.set(CHAT, "", 0, TEXT);
		drafts.set(CHAT, TEXT);
		expect(draftIn(drafts, CHAT, 0)).toBe(source);
		await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(1));
		expect(record.mock.calls[0]?.[2].signal.aborted).toBe(true);

		drafts.set(CHAT, `${TEXT}!`);
		drafts.set(CHAT, "", 0, `${TEXT}!`);
		await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(2));
		expect(record.mock.calls[1]?.[2]).toMatchObject({ text: `${TEXT}!` });
	});

	it("keeps each topic's draft, and each user's, apart", async () => {
		const general = follow(0);
		const topic = follow(3, "Nháp của chủ đề", 6);
		drafts.set(CHAT, "", 3);
		expect(draftIn(drafts, CHAT, 3)).toBeNull();
		expect(draftIn(drafts, CHAT, 0)).toBe(general);
		expect(draftIn(new Drafts(2, null), CHAT, 0)).toBeNull();
		expect(topic.topicId).toBe(3);
	});
});
