// In-memory KbService for tests and the visual harness: one user's documents,
// collections, pins and trash, the switch's status, keyword search and saving
// from a message. Never imported by production code.
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type ConnectRouter } from "@connectrpc/connect";
import {
	KbCollectionSchema,
	KbDocumentKind,
	KbDocumentSchema,
	KbFileSchema,
	KbScope,
	KbSearchScope,
	KbService,
	KbState,
	type KbCollection,
	type KbDocument,
	type KbFile,
} from "@achoo254/chat-proto/kb";

/** "Now" for the fake's times, so lists read "5 phút trước" and the like. */
export const FAKE_NOW = Math.floor(Date.now() / 1000);

let nextUuid = 0;
/** A UUID-shaped id, deterministic per fake. */
export function fakeUuid(): string {
	nextUuid += 1;
	return `00000000-0000-4000-8000-${nextUuid.toString(16).padStart(12, "0")}`;
}

interface StoredDoc {
	doc: KbDocument;
	markdown: string;
	/** Where it was saved from in Chat. */
	sources: { chatId: number; seq: number }[];
	backlinks: string[];
	outgoing: { id: string; title: string }[];
}

export class FakeKb {
	/** Answers every call with failed_precondition kb_disabled. */
	disabled = false;
	state = KbState.CHAT;
	writable = true;
	hold = false;
	filesEnabled = true;
	selfId = 0;
	readonly docs = new Map<string, StoredDoc>();
	readonly collections = new Map<string, KbCollection>();
	readonly pins: string[] = [];
	/** The next SaveKbFromMessage of a file answers these copies (and saves nothing) unless keep_duplicate. */
	duplicateOnSave: KbFile[] = [];
	/** Calls, in order: "name:detail". */
	readonly calls: string[] = [];
	/** Images signed for display, by address as written. */
	imageUrls: Record<string, string> = {};

	addCollection(name: string, init: { parentId?: string; hidden?: boolean; id?: string } = {}): KbCollection {
		const c = create(KbCollectionSchema, {
			id: init.id ?? fakeUuid(),
			parentId: init.parentId ?? "",
			name,
			sortOrder: this.collections.size,
			hiddenFromAi: init.hidden ?? false,
			createdAt: BigInt(FAKE_NOW - 86_400 * 30),
			updatedAt: BigInt(FAKE_NOW - 86_400 * 30),
		});
		this.collections.set(c.id, c);
		return c;
	}

	addDocument(
		title: string,
		markdown: string,
		init: {
			id?: string;
			collectionId?: string;
			library?: boolean;
			isPublic?: boolean;
			hidden?: boolean;
			updatedAgo?: number;
			ownerId?: number;
			tags?: string[];
			lang?: string;
			translationGroupId?: string;
			file?: { name: string; size: number; textState?: string; textStatus?: string; missing?: string[] };
			sources?: { chatId: number; seq: number }[];
		} = {},
	): KbDocument {
		const id = init.id ?? fakeUuid();
		const updated = FAKE_NOW - (init.updatedAgo ?? 3600);
		const file =
			init.file === undefined
				? undefined
				: create(KbFileSchema, {
						id: fakeUuid(),
						documentId: id,
						name: init.file.name,
						mime: "application/octet-stream",
						size: BigInt(init.file.size),
						sha256: "ab".repeat(32),
						createdAt: BigInt(updated),
						text: { state: init.file.textState ?? "done", status: init.file.textStatus ?? "complete", missing: init.file.missing ?? [] },
					});
		const doc = create(KbDocumentSchema, {
			id,
			ownerId: BigInt(init.ownerId ?? this.selfId),
			scope: init.library === true ? KbScope.LIBRARY : KbScope.PERSONAL,
			collectionId: init.collectionId ?? "",
			title,
			kind: file === undefined ? KbDocumentKind.NOTE : KbDocumentKind.OFFICE,
			lang: init.lang ?? "vi",
			translationGroupId: init.translationGroupId ?? "",
			isPublic: init.isPublic ?? init.library === true,
			indexable: false,
			hiddenFromAi: init.hidden ?? false,
			authorName: "",
			sortOrder: this.docs.size,
			version: 1,
			tags: init.tags ?? [],
			createdAt: BigInt(updated),
			updatedAt: BigInt(updated),
			deletedAt: 0n,
			purgeAt: 0n,
			file,
		});
		this.docs.set(id, { doc, markdown, sources: init.sources ?? [], backlinks: [], outgoing: [] });
		return doc;
	}

	/** Makes `from` link to `to` ([[ ]] in its text) and `to` list `from` as a backlink. */
	link(from: string, to: string): void {
		const a = this.docs.get(from);
		const b = this.docs.get(to);
		if (a === undefined || b === undefined) return;
		a.outgoing.push({ id: to, title: b.doc.title });
		b.backlinks.push(from);
	}

	/** Puts a document in the trash as the server would. */
	moveToTrash(id: string): void {
		this.replace(id, { deletedAt: BigInt(FAKE_NOW - 120), purgeAt: BigInt(FAKE_NOW + 30 * 86_400 - 120) });
	}

	trashed(): KbDocument[] {
		return [...this.docs.values()].map((d) => d.doc).filter((d) => d.deletedAt !== 0n);
	}

	private live(): KbDocument[] {
		return [...this.docs.values()].map((d) => d.doc).filter((d) => d.deletedAt === 0n && Number(d.ownerId) === this.selfId);
	}

	private gate(write = false): void {
		if (this.disabled) throw new ConnectError("kb_disabled: the knowledge base is not turned on", Code.FailedPrecondition);
		if (write && !this.writable) throw new ConnectError("kb_closed: the knowledge base does not write now", Code.FailedPrecondition);
	}

	private stored(id: string): StoredDoc {
		const d = this.docs.get(id);
		if (d === undefined || d.doc.deletedAt !== 0n) throw new ConnectError("kb_not_found: no such document", Code.NotFound);
		return d;
	}

	private replace(id: string, change: Partial<KbDocument>): KbDocument {
		const d = this.docs.get(id);
		if (d === undefined) throw new ConnectError("kb_not_found: no such document", Code.NotFound);
		d.doc = create(KbDocumentSchema, { ...d.doc, ...change });
		return d.doc;
	}

	routes(router: ConnectRouter): void {
		router.service(KbService, {
			getKbStatus: () => {
				this.calls.push("status");
				this.gate();
				const readable = this.state === KbState.CHAT || this.state === KbState.CHAT_READ;
				return {
					state: this.state,
					hold: this.hold,
					readable,
					writable: readable && this.writable && this.state === KbState.CHAT && !this.hold,
					shared: readable,
					filesEnabled: this.filesEnabled,
					maxFileBytes: BigInt(25 * 1024 * 1024),
					trashDays: 30,
				};
			},
			listKbDocuments: () => {
				this.gate();
				return { documents: this.live() };
			},
			listKbCollections: () => {
				this.gate();
				return { collections: [...this.collections.values()] };
			},
			listKbPins: () => {
				this.gate();
				const pinned: KbDocument[] = [];
				for (const id of this.pins) {
					const d = this.docs.get(id)?.doc;
					if (d !== undefined && d.deletedAt === 0n) pinned.push(d);
				}
				return { documents: pinned };
			},
			listKbTrash: () => {
				this.gate();
				return { documents: this.trashed() };
			},
			getKbDocument: (req) => {
				this.gate();
				this.calls.push(`get:${req.id}`);
				const d = this.stored(req.id);
				const own = Number(d.doc.ownerId) === this.selfId;
				return {
					document: d.doc,
					markdown: d.markdown,
					outgoing: d.outgoing.map((l) => ({ documentId: l.id, title: l.title })),
					backlinks: d.backlinks.map((id) => ({ documentId: id, title: this.docs.get(id)?.doc.title ?? "" })),
					sources: own ? d.sources.map((s) => ({ chatId: BigInt(s.chatId), seq: BigInt(s.seq), savedAt: BigInt(FAKE_NOW - 600) })) : [],
					imageUrls: this.imageUrls,
					imageUrlsExpireAt: BigInt(FAKE_NOW + 600),
				};
			},
			searchKb: (req) => {
				this.gate();
				this.calls.push(`search:${req.scope}:${req.query}`);
				const words = req.query.toLowerCase().split(/\s+/).filter((w) => w !== "");
				const scope = req.scope === KbSearchScope.UNSPECIFIED ? KbSearchScope.PERSONAL : req.scope;
				const hits = this.live()
					.filter((d) => scope === KbSearchScope.ALL || (scope === KbSearchScope.LIBRARY ? d.scope === KbScope.LIBRARY : d.scope === KbScope.PERSONAL))
					.filter((d) => {
						const text = `${d.title}\n${this.docs.get(d.id)?.markdown ?? ""}`.toLowerCase();
						return words.every((w) => text.includes(w));
					})
					.map((d) => ({ document: d, anchor: "", heading: "", snippet: [{ text: d.title, match: true }], exact: true }));
				return { hits, nextOffset: 0, suggestion: hits.length === 0 && req.query === "may nuoc nong" ? "máy nước nóng" : "" };
			},
			setKbPinned: (req) => {
				this.gate(true);
				this.calls.push(`pin:${req.id}:${req.pinned}`);
				const at = this.pins.indexOf(req.id);
				if (req.pinned && at < 0) this.pins.push(req.id);
				if (!req.pinned && at >= 0) this.pins.splice(at, 1);
				return {};
			},
			moveKbDocument: (req) => {
				this.gate(true);
				this.calls.push(`move:${req.id}:${req.collectionId}`);
				return { document: this.replace(req.id, { collectionId: req.collectionId }) };
			},
			createKbCollection: (req) => {
				this.gate(true);
				this.calls.push(`collection:${req.name}:${req.parentId}`);
				return { collection: this.addCollection(req.name, { parentId: req.parentId }) };
			},
			trashKbDocument: (req) => {
				this.gate(true);
				this.calls.push(`trash:${req.id}`);
				this.stored(req.id);
				return { document: this.replace(req.id, { deletedAt: BigInt(FAKE_NOW - 60), purgeAt: BigInt(FAKE_NOW + 30 * 86_400) }) };
			},
			restoreKbDocument: (req) => {
				this.gate(true);
				this.calls.push(`restore:${req.id}`);
				return { document: this.replace(req.id, { deletedAt: 0n, purgeAt: 0n }) };
			},
			purgeKbDocument: (req) => {
				this.gate(true);
				this.calls.push(`purge:${req.id}`);
				this.docs.delete(req.id);
				return {};
			},
			setKbDocumentHiddenFromAI: (req) => {
				this.gate(true);
				this.calls.push(`hide:${req.id}:${req.hidden}`);
				this.stored(req.id);
				return { document: this.replace(req.id, { hiddenFromAi: req.hidden }) };
			},
			setKbCollectionHiddenFromAI: (req) => {
				this.gate(true);
				this.calls.push(`hide-collection:${req.id}:${req.hidden}`);
				const c = this.collections.get(req.id);
				if (c === undefined) throw new ConnectError("kb_not_found: no such collection", Code.NotFound);
				const next = create(KbCollectionSchema, { ...c, hiddenFromAi: req.hidden });
				this.collections.set(c.id, next);
				return { collection: next };
			},
			saveKbFromMessage: (req) => {
				this.gate(true);
				this.calls.push(`save:${req.chatId}:${req.seq}:${req.file ? "file" : "text"}:${req.collectionId}:${req.keepDuplicate}`);
				if (req.file && this.duplicateOnSave.length > 0 && !req.keepDuplicate) return { duplicates: this.duplicateOnSave };
				const doc = this.addDocument(req.title === "" ? "Tin nhắn đã lưu" : req.title, "Nội dung tin nhắn", {
					collectionId: req.collectionId,
					sources: [{ chatId: Number(req.chatId), seq: Number(req.seq) }],
					updatedAgo: 0,
				});
				return { document: doc };
			},
			getKbFileUrl: (req) => {
				this.gate();
				return { url: `https://media.example/kb/d/${req.fileId}`, expiresAt: BigInt(FAKE_NOW + 300) };
			},
		});
	}
}
