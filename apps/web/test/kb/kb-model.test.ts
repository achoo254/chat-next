// The pure parts of Knowledge: passages cut as the server cuts them, why a
// document is hidden from AI, the system collections, tags, the lasting
// addresses (the removed collection and Library pages among them), the
// error words and the access the sidebar follows.
import { kbPaths, parseKbView } from "../../src/kb/kb-paths.ts";
import { Code, ConnectError } from "@connectrpc/connect";
import { describe, expect, it } from "vitest";
import type { KbCollection, KbDocument, KbStatus } from "../../src/kb/kb-api.ts";
import { kbError } from "../../src/kb/kb-client.ts";
import { accessOf } from "../../src/kb/kb-gate.ts";
import { aiHiddenReason, byRecent, CollectionTree, daysLeft, listedHidden, relativeTime, titleOf } from "../../src/kb/kb-model.ts";
import { documentsWithTag, tagIndex } from "../../src/kb/kb-tag-browse.tsx";
import { passageAnchor, slugify, splitSections } from "../../src/kb/kb-sections.ts";
import { viKb } from "../../src/kb/copy-vi.ts";
import { matchRoute, returnPathFor } from "../../src/router.tsx";

const COLLECTION: KbCollection = { id: "c1", parentId: "", name: "Nhà cửa", sortOrder: 0, hiddenFromAi: false, purpose: "", createdAt: 0, updatedAt: 0 };

function doc(init: Partial<KbDocument>): KbDocument {
	return {
		id: "d1",
		ownerId: 1,
		scope: "personal",
		collectionId: "",
		title: "Tài liệu",
		kind: "note",
		lang: "vi",
		translationGroupId: "",
		isPublic: false,
		indexable: false,
		hiddenFromAi: false,
		authorName: "",
		sortOrder: 0,
		version: 1,
		tags: [],
		createdAt: 0,
		updatedAt: 0,
		deletedAt: 0,
		purgeAt: 0,
		origin: "human",
		aiModel: "",
		confidence: 0,
		classification: "normal",
		classificationBy: "",
		file: null,
		...init,
	};
}

describe("passages", () => {
	// The server's own case (server/internal/kb/search_test.go TestChunkAnchors).
	it("keeps the server's anchors, code fences included", () => {
		const md = "Mở đầu\n\n## Ví dụ\n\nmột\n\n## Ví dụ\n\nhai\n\n## Ví dụ 2\n\nba\n\n```\n## không phải tiêu đề\n```\n\n## Bước 2 — Gửi ARP Request\n\nbốn\n\n## Trống";
		const sections = splitSections(md, "vi");
		expect(sections.map((s) => s.anchor)).toEqual(["tong-quan", "vi-du", "vi-du-2", "vi-du-2-2", "buoc-2-gui-arp-request", "trong"]);
		expect(sections[3]?.body).toContain("## không phải tiêu đề");
		// A heading with nothing under it is no passage on the server, but still a heading to read.
		expect(sections[5]?.body).toBe("");
	});

	it("skips the title line and names the overview by language", () => {
		const sections = splitSections("# Tiêu đề\n\nIntro\n\n### Sub *one*", "en");
		expect(sections.map((s) => [s.anchor, s.depth, s.heading])).toEqual([
			["overview", 0, ""],
			["sub-one", 3, "Sub *one*"],
		]);
	});

	it("slugs like the server, đ and length included", () => {
		expect(slugify("Bước 2 — Gửi ARP Request")).toBe("buoc-2-gui-arp-request");
		expect(slugify("Đường đi `code` [x](y)")).toBe("duong-di-code-xy");
		expect(slugify("a".repeat(100))).toHaveLength(80);
	});

	it("lands a long passage's part on the passage", () => {
		expect(passageAnchor("dai--2")).toBe("dai");
		expect(passageAnchor("vi-du-2")).toBe("vi-du-2");
	});
});

describe("hidden from AI", () => {
	const parent: KbCollection = { ...COLLECTION, id: "p", name: "AI ghi", purpose: "ai_inbox", hiddenFromAi: true };
	const child: KbCollection = { ...COLLECTION, id: "c", parentId: "p", name: "Bảo hành" };
	const tree = new CollectionTree([parent, child]);
	const never = () => false;

	it("names the document itself first", () => {
		expect(aiHiddenReason(doc({ hiddenFromAi: true, collectionId: "c" }), tree, [], never)).toEqual({ kind: "self" });
	});

	it("names the system collection above it turned off for AI, as the server hides it", () => {
		const reason = aiHiddenReason(doc({ collectionId: "c" }), tree, [], never);
		expect(reason?.kind === "system" ? reason.collection.name : "").toBe("AI ghi");
		expect(listedHidden(doc({ collectionId: "c" }), tree)).toBe(true);
	});

	it("names the chat it was saved from when the user hid that chat", () => {
		const reason = aiHiddenReason(doc({}), new CollectionTree([]), [{ chatId: 7, seq: 3, savedAt: 0 }], (chatId) => chatId === 7);
		expect(reason).toEqual({ kind: "chat" });
		expect(aiHiddenReason(doc({}), new CollectionTree([]), [], never)).toBeNull();
	});

	it("stops at a broken or looping parent chain", () => {
		const loop = new CollectionTree([
			{ ...COLLECTION, id: "a", parentId: "b" },
			{ ...COLLECTION, id: "b", parentId: "a" },
		]);
		expect(loop.chain("a").map((c) => c.id)).toEqual(["a", "b"]);
	});
});

describe("lists", () => {
	it("finds the system collections by purpose and what sits under them", () => {
		const memory: KbCollection = { ...COLLECTION, id: "m", name: "Trí nhớ", purpose: "memory" };
		const inbox: KbCollection = { ...COLLECTION, id: "i", name: "AI ghi", purpose: "ai_inbox" };
		const topic: KbCollection = { ...COLLECTION, id: "t", parentId: "m", name: "Công việc", purpose: "" };
		const tree = new CollectionTree([memory, inbox, topic]);
		expect(tree.byPurpose("ai_inbox")?.id).toBe("i");
		expect(tree.byPurpose("memory")?.id).toBe("m");
		expect(new CollectionTree([topic]).byPurpose("memory")).toBeUndefined();
		expect(tree.isUnder("t", "m")).toBe(true);
		expect(tree.isUnder("t", "i")).toBe(false);
		expect(tree.path("t").map((c) => c.name)).toEqual(["Trí nhớ", "Công việc"]);
	});

	it("puts the latest change first", () => {
		const list = byRecent([doc({ id: "old", updatedAt: 1 }), doc({ id: "new", updatedAt: 9 })]);
		expect(list.map((d) => d.id)).toEqual(["new", "old"]);
	});

	it("indexes tags case aside, the most used first, and lists a tag's documents across shelves", () => {
		const docs = [
			doc({ id: "a", tags: ["Docker", "Linux"], updatedAt: 1 }),
			doc({ id: "b", scope: "library", tags: ["docker"], updatedAt: 5 }),
			doc({ id: "c", tags: ["Nhà cửa"], updatedAt: 3 }),
		];
		expect(tagIndex(docs)).toEqual([
			{ tag: "Docker", count: 2 },
			{ tag: "Linux", count: 1 },
			{ tag: "Nhà cửa", count: 1 },
		]);
		expect(documentsWithTag(docs, " DOCKER ").map((d) => d.id)).toEqual(["b", "a"]);
		expect(documentsWithTag(docs, "Cloud")).toEqual([]);
	});

	it("says times the way the mockup does", () => {
		const now = 1_000_000;
		expect(relativeTime(now - 5 * 60, now, viKb)).toBe("5 phút trước");
		expect(relativeTime(now - 30 * 3600, now, viKb)).toBe("hôm qua");
		expect(relativeTime(now - 9 * 86_400, now, viKb)).toBe("tuần trước");
		expect(daysLeft(now + 28 * 86_400, now)).toBe(28);
		expect(daysLeft(now - 10, now)).toBe(0);
	});
});

describe("titles", () => {
	it("names a note saved without a title instead of showing a blank row", () => {
		expect(titleOf({ title: "Docker" }, viKb)).toBe("Docker");
		expect(titleOf({ title: "" }, viKb)).toBe("Không tiêu đề");
		expect(titleOf({ title: "  " }, viKb)).toBe("Không tiêu đề");
	});
});

describe("addresses", () => {
	const id = "0f1e2d3c-4b5a-4968-8776-655443322110";

	it("keeps a document's UUID address and the source message's", () => {
		expect(matchRoute(kbPaths.doc(id))).toEqual({ name: "kb", rest: ["d", id] });
		expect(parseKbView(["d", id])).toEqual({ page: "doc", id });
		expect(parseKbView(["d", id.toUpperCase()])).toEqual({ page: "doc", id });
		expect(matchRoute(kbPaths.source(12, 34))).toEqual({ name: "kb", rest: ["m", "12", "34"] });
		expect(parseKbView(["m", "12", "34"])).toEqual({ page: "source", chatId: 12, seq: 34 });
		expect(matchRoute("/kb")).toEqual({ name: "kb", rest: [] });
		expect(parseKbView([])).toEqual({ page: "recent" });
		expect(parseKbView(["trash"])).toEqual({ page: "trash" });
	});

	it("refuses what is not an address of Knowledge", () => {
		expect(parseKbView(["d", "not-a-uuid"])).toBeNull();
		expect(parseKbView(["m", "0", "1"])).toBeNull();
		expect(parseKbView(["shares"])).toBeNull();
		// The collection and Library pages are gone: their old addresses are not pages (the screen goes to /kb).
		expect(parseKbView(["collections"])).toBeNull();
		expect(parseKbView(["library"])).toBeNull();
		expect(parseKbView(["c", "0f1e2d3c-4b5a-4968-8776-655443322110"])).toBeNull();
		expect(parseKbView(["d", "0f1e2d3c-4b5a-4968-8776-655443322110", "present"])).toEqual({ page: "present", id: "0f1e2d3c-4b5a-4968-8776-655443322110" });
	});

	it("reads the editor, the history, a new note, the memory and the unsent edits", () => {
		const id = "0f1e2d3c-4b5a-4968-8776-655443322110";
		expect(parseKbView(["d", id, "edit"])).toEqual({ page: "edit", id });
		expect(parseKbView(["d", id.toUpperCase(), "history"])).toEqual({ page: "history", id });
		expect(parseKbView(["new"])).toEqual({ page: "new" });
		expect(parseKbView(["memory"])).toEqual({ page: "memory" });
		expect(parseKbView(["drafts"])).toEqual({ page: "drafts" });
		expect(kbPaths.memory("a b")).toBe("/kb/memory?undo=a%20b");
		expect(kbPaths.newNote("new:x")).toBe("/kb/new?draft=new%3Ax");
		expect(kbPaths.tag("Hạ tầng & mạng")).toBe("/kb/search?tag=H%E1%BA%A1%20t%E1%BA%A7ng%20%26%20m%E1%BA%A1ng");
		expect(kbPaths.aiInbox()).toBe("/kb/memory#ai-inbox");
	});

	it("comes back to a search after signing in", () => {
		expect(returnPathFor("/kb/search", "?q=abc")).toBe("/kb/search?q=abc");
	});
});

describe("errors and access", () => {
	it("reads the code word of a refusal", () => {
		expect(kbError(new ConnectError("kb_disabled: off", Code.FailedPrecondition)).kind).toBe("disabled");
		expect(kbError(new ConnectError("kb_conflict: changed; current_version=3", Code.Aborted)).kind).toBe("conflict");
		expect(kbError(ConnectError.from(new TypeError("Failed to fetch"))).kind).toBe("network");
		expect(kbError(new ConnectError("boom", Code.Internal)).kind).toBe("other");
	});

	it("shows Knowledge only while the server serves it to this user", () => {
		const status: KbStatus = { state: "chat", hold: false, readable: true, writable: true, filesEnabled: true, maxFileBytes: 1, trashDays: 30, officeOrigin: "", shareOrigin: "" };
		expect(accessOf(status)).toEqual({ visible: true, writable: true });
		expect(accessOf({ ...status, state: "chat-read", writable: false })).toEqual({ visible: true, writable: false });
		expect(accessOf({ ...status, state: "legacy", readable: false, writable: false })).toEqual({ visible: false, writable: false });
		expect(accessOf(null)).toEqual({ visible: false, writable: false });
	});
});
