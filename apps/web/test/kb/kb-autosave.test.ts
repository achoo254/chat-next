// Saving while editing: the text is kept in the browser first, sent made from
// its base version with one operation id per text, never overwrites a newer
// version, survives a lost network, and is never sent for another account.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KbError, type KbApi, type KbDocument, type KbEdit, type KbNewDocument } from "../../src/kb/kb-api.ts";
import { DocumentSaver, type SaveState } from "../../src/kb/kb-autosave.ts";
import { memoryDrafts, type DraftStore } from "../../src/kb/kb-drafts.ts";

const ME = 7;
const ID = "0f1e2d3c-4b5a-4968-8776-655443322110";

function doc(version: number, title = "Tiêu đề"): KbDocument {
	return {
		id: ID, ownerId: ME, scope: "personal", collectionId: "", title, kind: "note", lang: "vi", translationGroupId: "", isPublic: false,
		indexable: false, hiddenFromAi: false, authorName: "", sortOrder: 0, version, tags: [], createdAt: 0, updatedAt: 0, deletedAt: 0, purgeAt: 0, file: null, origin: "human", aiModel: "", confidence: 0, classification: "normal", classificationBy: "",
	};
}

/** A server holding one document; `fail` decides how the next edit fails. */
class FakeServer {
	version = 1;
	sessionUser = ME;
	edits: KbEdit[] = [];
	creates: KbNewDocument[] = [];
	fail: KbError | null = null;
	readonly api = {
		sessionUserId: () => Promise.resolve(this.sessionUser),
		createDocument: (r: KbNewDocument) => {
			this.creates.push(r);
			return Promise.resolve(doc(1, r.title));
		},
		editDocument: (r: KbEdit) => {
			this.edits.push(r);
			if (this.fail !== null) {
				const err = this.fail;
				return Promise.reject(err);
			}
			if (r.baseVersion !== this.version) return Promise.reject(new KbError("conflict", `kb_conflict: changed; current_version=${this.version}`));
			this.version += 1;
			return Promise.resolve(doc(this.version, r.title));
		},
	} as unknown as KbApi; // only the calls the saver makes
}

let server: FakeServer;
let store: DraftStore;
let states: SaveState[];

function saver(init: Partial<ConstructorParameters<typeof DocumentSaver>[0]> = {}): DocumentSaver {
	return new DocumentSaver({
		api: server.api, store, userId: ME, document: doc(1), title: "Tiêu đề", markdown: "a", baseVersion: 1, serverTitle: "Tiêu đề", serverMarkdown: "a",
		lang: "vi", onState: (s) => states.push(s), onSaved: () => undefined, draftDelay: 1, sendDelay: 5, retryDelay: 20, ...init,
	});
}

beforeEach(() => {
	vi.useFakeTimers();
	server = new FakeServer();
	store = memoryDrafts();
	states = [];
});

afterEach(() => {
	vi.useRealTimers();
});

describe("DocumentSaver", () => {
	it("keeps the text here, sends it from its base, and drops the draft once the server has it", async () => {
		const s = saver();
		s.change("Tiêu đề", "a b");
		await vi.advanceTimersByTimeAsync(2);
		expect((await store.get(ME, ID))?.markdown).toBe("a b");
		await vi.advanceTimersByTimeAsync(10);
		expect(server.edits).toEqual([expect.objectContaining({ id: ID, baseVersion: 1, markdown: "a b" })]);
		expect(s.current()).toEqual({ kind: "saved" });
		expect(await store.get(ME, ID)).toBeNull();
		s.change("Tiêu đề", "a b c");
		await vi.advanceTimersByTimeAsync(10);
		expect(server.edits[1]).toMatchObject({ baseVersion: 2 });
	});

	it("never overwrites a version made elsewhere: it stops and keeps the draft", async () => {
		server.version = 3;
		const s = saver();
		s.change("Tiêu đề", "của tôi");
		await vi.advanceTimersByTimeAsync(20);
		expect(s.current()).toEqual({ kind: "conflict", current: 3 });
		expect((await store.get(ME, ID))?.markdown).toBe("của tôi");
		s.change("Tiêu đề", "của tôi nữa");
		await vi.advanceTimersByTimeAsync(20);
		expect(server.edits).toHaveLength(1);
		// Merged on top of version 3, it goes again.
		await s.rebase(3, { title: "Tiêu đề", markdown: "của máy kia" }, { title: "Tiêu đề", markdown: "đã gộp" });
		expect(server.edits[1]).toMatchObject({ baseVersion: 3, markdown: "đã gộp" });
		expect(s.current()).toEqual({ kind: "saved" });
	});

	it("opens a draft older than the document as a conflict", () => {
		const s = saver({ document: doc(4), baseVersion: 2 });
		expect(s.current()).toEqual({ kind: "conflict", current: 4 });
	});

	it("retries the same text with the same operation id after a lost network", async () => {
		server.fail = new KbError("network");
		const s = saver();
		s.change("Tiêu đề", "mất mạng");
		await vi.advanceTimersByTimeAsync(10);
		expect(s.current()).toEqual({ kind: "local", offline: true });
		server.fail = null;
		await vi.advanceTimersByTimeAsync(25);
		expect(server.edits).toHaveLength(2);
		expect(server.edits[1]?.opId).toBe(server.edits[0]?.opId);
		expect(s.current()).toEqual({ kind: "saved" });
		s.change("Tiêu đề", "khác");
		await vi.advanceTimersByTimeAsync(10);
		expect(server.edits[2]?.opId).not.toBe(server.edits[0]?.opId);
	});

	it("sends nothing while the session is another account's, and keeps the draft", async () => {
		server.sessionUser = 99;
		const s = saver();
		s.change("Tiêu đề", "riêng");
		await vi.advanceTimersByTimeAsync(20);
		expect(server.edits).toHaveLength(0);
		expect(s.current()).toEqual({ kind: "wrong-account" });
		expect((await store.get(ME, ID))?.markdown).toBe("riêng");
		// Signed back in as the author: the next check lets it go.
		server.sessionUser = ME;
		s.recheck();
		await vi.advanceTimersByTimeAsync(5);
		expect(server.edits).toHaveLength(1);
	});

	it("creates a new note under its draft's operation id, then writes its text as an edit", async () => {
		const s = saver({ document: null, title: "", markdown: "", baseVersion: 0, serverTitle: "", serverMarkdown: "" });
		const key = s.draftKey;
		expect(key).toMatch(/^new:/);
		s.change("Mới", "nội dung");
		await vi.advanceTimersByTimeAsync(20);
		expect(server.creates).toEqual([expect.objectContaining({ title: "", markdown: "", opId: key.slice(4) })]);
		expect(server.edits).toEqual([expect.objectContaining({ id: ID, baseVersion: 1, markdown: "nội dung" })]);
		expect(await store.get(ME, key)).toBeNull();
	});

	it("keeps the text when the server refuses it", async () => {
		server.fail = new KbError("closed");
		const s = saver();
		s.change("Tiêu đề", "đang chuyển dữ liệu");
		await vi.advanceTimersByTimeAsync(20);
		expect(s.current()).toEqual({ kind: "refused", error: "closed" });
		expect((await store.get(ME, ID))?.markdown).toBe("đang chuyển dữ liệu");
	});
});
