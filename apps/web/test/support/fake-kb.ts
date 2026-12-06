// In-memory KbService for tests and the visual harness: one user's documents,
// collections, pins and trash, the switch's status, keyword search, saving
// from a message, versions (edits made from a base version, restores) and
// the AI memory. Never imported by production code.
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
	KbShareExpiry,
	KbShareSchema,
	KbState,
	type KbCollection,
	type KbDocument,
	type KbFile,
	KbMeaningState,
	KbMemorySyncMachineSchema,
	type KbMemorySyncMachine,
	KbIntelSourceListSchema,
	KbIntelSourceState,
	type KbIntelSource,
	type KbIntelReader,
	KbArchDecider,
	KbArchDecision,
	KbArchSourceKind,
	KbArchSourceListSchema,
	KbArchSourceState,
	type KbArchSource,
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
	versions: FakeVersion[];
}

interface FakeVersion {
	version: number;
	title: string;
	markdown: string;
	via: string;
	restoredFrom: number;
	createdAt: number;
	summary: string;
}

/** A memory topic of the fake: its document's id, chat and the facts the topic holds. */
export interface FakeTopic {
	readonly id: string;
	readonly chatId: number;
	readonly sensitive: boolean;
	readonly repo: string;
	readonly machine: string;
}

export class FakeKb {
	/** Answers every call with failed_precondition kb_disabled. */
	disabled = false;
	/** How the search by meaning answers: the machine is off unless a test turns it on. */
	meaning: { state: KbMeaningState; ids: string[]; delayMs: number } = { state: KbMeaningState.MACHINE_OFF, ids: [], delayMs: 0 };
	state = KbState.CHAT;
	writable = true;
	hold = false;
	filesEnabled = true;
	/** The Office editor GetKbStatus names; "" for none. */
	officeOrigin = "";
	/** The share site GetKbStatus names; "" while it is off. */
	shareOrigin = "";
	/** Live secret links, by document id. */
	readonly links = new Map<string, { last4: string; createdAt: number; expiresAt: number }>();
	/** Where a PDF checked safe is shown from (GetKbFileUrl inline). */
	inlinePdfUrl = (fileId: string) => `https://media.example/kb/v/${fileId}`;
	/** Text read from each file, by file id (GetKbFileText). */
	readonly fileTexts = new Map<string, string>();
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
	readonly topics: FakeTopic[] = [];
	memoryPaused = false;
	memorySensitive = false;
	/** Undo tokens of memory writes → the topic they made (trashed on undo). */
	readonly undos = new Map<string, string>();
	/** The machines syncing the memory, as ListKbMemorySyncMachines answers them. */
	syncMachines: Partial<Omit<KbMemorySyncMachine, "$typeName">>[] = [];
	/** The intelligence sources and their reader, as ListKbIntelSources answers them. */
	intelSources: Partial<Omit<KbIntelSource, "$typeName">>[] = [];
	intelReader: Partial<Omit<KbIntelReader, "$typeName">> | null = null;
	/** Chats SetKbIntelSource refuses as hidden from AI. */
	readonly intelHidden = new Set<bigint>();

	/** The architecture sources, keywords and readers, as GetArchSources answers them. */
	archSources: Partial<Omit<KbArchSource, "$typeName">>[] = [];
	archKeywords: string[] = [];
	archReader: Partial<Omit<KbIntelReader, "$typeName">> | null = null;
	archIntelReader: Partial<Omit<KbIntelReader, "$typeName">> | null = null;
	/** Set: AddArchSource refuses every source with these words, as the server does a reference it finds invalid. */
	archAddRefusal: string | null = null;

	private archList() {
		return create(KbArchSourceListSchema, {
			reader: this.archReader ?? undefined,
			intelReader: this.archIntelReader ?? undefined,
			keywords: this.archKeywords,
			sources: this.archSources,
			maxKeywords: 30,
		});
	}

	private intelList() {
		return create(KbIntelSourceListSchema, { reader: this.intelReader ?? undefined, sources: this.intelSources, maxSources: 50 });
	}

	/** The share state of document id, as GetKbShare answers it. */
	share(id: string) {
		const d = this.stored(id).doc;
		const l = this.links.get(id);
		return create(KbShareSchema, {
			isPublic: d.isPublic,
			indexable: d.indexable,
			link: l === undefined ? undefined : { last4: l.last4, createdAt: BigInt(l.createdAt), expiresAt: BigInt(l.expiresAt) },
			inMemory: this.topics.some((t) => t.id === id),
		});
	}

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
			file?: { name: string; size: number; textState?: string; textStatus?: string; missing?: string[]; pdfCheck?: string };
			sources?: { chatId: number; seq: number }[];
			/** An AI capture: where it came from, the model and its confidence. */
			origin?: { origin: string; aiModel?: string; confidence?: number };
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
						pdfCheck: init.file.pdfCheck ?? (/\.pdf$/i.test(init.file.name) ? "safe" : ""),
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
			origin: init.origin?.origin ?? "human",
			aiModel: init.origin?.aiModel ?? "",
			confidence: init.origin?.confidence ?? 0,
		});
		this.docs.set(id, {
			doc,
			markdown,
			sources: init.sources ?? [],
			backlinks: [],
			outgoing: [],
			versions: [{ version: 1, title, markdown, via: "import", restoredFrom: 0, createdAt: updated, summary: "" }],
		});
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

	/** Writes a new version as an edit made elsewhere would (the editor's base is then stale). */
	addVersion(id: string, markdown: string, ago = 60, title?: string): void {
		const d = this.docs.get(id);
		if (d === undefined) return;
		const version = d.doc.version + 1;
		const t = title ?? d.doc.title;
		d.versions.push({ version, title: t, markdown, via: "editor", restoredFrom: 0, createdAt: FAKE_NOW - ago, summary: "" });
		d.markdown = markdown;
		d.doc = create(KbDocumentSchema, { ...d.doc, version, title: t, updatedAt: BigInt(FAKE_NOW - ago) });
	}

	/** A memory topic: a note in the memory collection with its facts. */
	addTopic(title: string, facts: readonly string[], init: { chatId?: number; sensitive?: boolean; updatedAgo?: number; repo?: string; machine?: string } = {}): KbDocument {
		let memory = [...this.collections.values()].find((c) => c.purpose === "memory");
		if (memory === undefined) {
			memory = create(KbCollectionSchema, { ...this.addCollection("Trí nhớ"), purpose: "memory" });
			this.collections.set(memory.id, memory);
		}
		const doc = this.addDocument(title, facts.map((f) => `- ${f}`).join("\n"), { collectionId: memory.id, updatedAgo: init.updatedAgo ?? 3600 });
		this.topics.push({ id: doc.id, chatId: init.chatId ?? 0, sensitive: init.sensitive ?? false, repo: init.repo ?? "", machine: init.machine ?? "" });
		return doc;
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

	private versionInfo(v: FakeVersion) {
		return {
			version: v.version,
			title: v.title,
			authorId: BigInt(this.selfId),
			via: v.via,
			aiMade: false,
			summary: v.summary,
			restoredFrom: v.restoredFrom,
			contentHash: "",
			createdAt: BigInt(v.createdAt),
		};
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
					officeOrigin: this.officeOrigin,
					shareOrigin: this.shareOrigin,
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
					outgoing: d.outgoing.map((l) => ({ documentId: l.id, title: l.title, written: l.title })),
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
				const inScope = this.live().filter(
					(d) => scope === KbSearchScope.ALL || (scope === KbSearchScope.LIBRARY ? d.scope === KbScope.LIBRARY : d.scope === KbScope.PERSONAL),
				);
				const held = (d: (typeof inScope)[number]) => {
					const text = `${d.title}\n${this.docs.get(d.id)?.markdown ?? ""}`.toLowerCase();
					return words.filter((w) => text.includes(w)).length;
				};
				const hit = (d: (typeof inScope)[number]) => ({ document: d, anchor: "", heading: "", snippet: [{ text: d.title, match: true }], exact: true });
				const hits = inScope.filter((d) => held(d) === words.length).map(hit);
				// The server's near group: at least half of two or more words, not all, when few documents hold them all.
				const near =
					words.length >= 2 && hits.length < 5
						? inScope.filter((d) => held(d) < words.length && held(d) >= Math.ceil(words.length / 2)).map((d) => ({ ...hit(d), exact: false }))
						: [];
				return { hits, nextOffset: 0, suggestion: hits.length === 0 && req.query === "may nuoc nong" ? "máy nước nóng" : "", near };
			},
			searchKbByMeaning: async (req) => {
				this.gate();
				this.calls.push(`meaning:${req.scope}:${req.query}`);
				const m = this.meaning;
				if (m.delayMs > 0) await new Promise((r) => setTimeout(r, m.delayMs));
				const hits = m.ids.flatMap((id) => {
					const d = this.docs.get(id);
					return d ? [{ document: d.doc, anchor: "", heading: "", snippet: [{ text: d.doc.title, match: false }], exact: false }] : [];
				});
				return { state: m.state, hits: m.state === KbMeaningState.OK ? hits : [] };
			},
			setKbPinned: (req) => {
				this.gate(true);
				this.calls.push(`pin:${req.id}:${req.pinned}`);
				const at = this.pins.indexOf(req.id);
				if (req.pinned && at < 0) this.pins.push(req.id);
				if (!req.pinned && at >= 0) this.pins.splice(at, 1);
				return {};
			},
			setKbDocumentTags: (req) => {
				this.gate(true);
				this.calls.push(`tags:${req.id}:${req.tags.join("|")}`);
				return { document: this.replace(req.id, { tags: [...new Set(req.tags.map((t) => t.trim()).filter((t) => t !== ""))].sort() }) };
			},
			suggestKbTags: (req) => {
				this.gate();
				this.calls.push(`suggest-tags:${req.id}`);
				const has = new Set(this.live().find((d) => d.id === req.id)?.tags.map((t) => t.toLowerCase()) ?? []);
				const text = `${this.live().find((d) => d.id === req.id)?.title ?? ""}\n${this.docs.get(req.id)?.markdown ?? ""}`.toLowerCase();
				const used = [...new Set(this.live().filter((d) => d.id !== req.id).flatMap((d) => d.tags))];
				return { tags: used.filter((t) => !has.has(t.toLowerCase()) && text.includes(t.toLowerCase())) };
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
			deleteKbCollection: (req) => {
				this.gate(true);
				this.calls.push(`delete-collection:${req.id}`);
				if (!this.collections.has(req.id)) throw new ConnectError("kb_not_found: no such collection", Code.NotFound);
				const held =
					[...this.collections.values()].some((c) => c.parentId === req.id) ||
					[...this.docs.values()].some((d) => d.doc.collectionId === req.id && d.doc.deletedAt === 0n);
				if (held) throw new ConnectError("kb_collection_not_empty: the collection is not empty", Code.FailedPrecondition);
				this.collections.delete(req.id);
				return {};
			},
			trashKbDocument: (req) => {
				this.gate(true);
				this.calls.push(`trash:${req.id}`);
				this.stored(req.id);
				return { document: this.replace(req.id, { deletedAt: BigInt(FAKE_NOW - 60), purgeAt: BigInt(FAKE_NOW + 30 * 86_400) }) };
			},
			markKbDocumentReviewed: (req) => {
				this.gate(true);
				this.calls.push(`reviewed:${req.id}`);
				this.stored(req.id);
				return { document: this.replace(req.id, { reviewedAt: BigInt(FAKE_NOW) }) };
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
			getKbShare: (req) => {
				this.gate();
				this.stored(req.id);
				return { share: this.share(req.id) };
			},
			setKbPublication: (req) => {
				this.gate(true);
				this.calls.push(`publish:${req.id}:${req.public}:${req.indexable}`);
				this.stored(req.id);
				if (req.indexable && !req.public) throw new ConnectError("kb_invalid: only a public document can be listed", Code.InvalidArgument);
				if (!req.public) this.links.delete(req.id);
				this.replace(req.id, { isPublic: req.public, indexable: req.indexable });
				return { share: this.share(req.id) };
			},
			createKbShareLink: (req) => {
				this.gate(true);
				this.calls.push(`link:${req.id}:${KbShareExpiry[req.expiry]}`);
				this.stored(req.id);
				const token = `tok${fakeUuid().replace(/-/g, "")}`.slice(0, 43);
				const days = req.expiry === KbShareExpiry.KB_SHARE_EXPIRY_NONE ? 0 : req.expiry === KbShareExpiry.KB_SHARE_EXPIRY_30_DAYS ? 30 : 7;
				this.links.set(req.id, { last4: token.slice(-4), createdAt: FAKE_NOW, expiresAt: days === 0 ? 0 : FAKE_NOW + days * 86_400 });
				return { token, share: this.share(req.id) };
			},
			revokeKbShareLink: (req) => {
				this.gate(true);
				this.calls.push(`revoke:${req.id}`);
				this.stored(req.id);
				this.links.delete(req.id);
				return { share: this.share(req.id) };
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
			listKbVersions: (req) => {
				this.gate();
				const d = this.stored(req.id);
				return { versions: [...d.versions].reverse().map((v) => this.versionInfo(v)) };
			},
			getKbVersion: (req) => {
				this.gate();
				const v = this.stored(req.id).versions.find((x) => x.version === req.version);
				if (v === undefined) throw new ConnectError("kb_not_found: no such version", Code.NotFound);
				return { version: this.versionInfo(v), markdown: v.markdown };
			},
			createKbDocument: (req) => {
				this.gate(true);
				this.calls.push(`create:${req.title}`);
				return { document: this.addDocument(req.title, req.markdown, { collectionId: req.collectionId, updatedAgo: 0 }) };
			},
			editKbDocument: (req) => {
				this.gate(true);
				this.calls.push(`edit:${req.id}:${req.baseVersion}`);
				const d = this.stored(req.id);
				if (req.baseVersion !== d.doc.version) throw new ConnectError(`kb_conflict: the document changed; current_version=${d.doc.version}`, Code.Aborted);
				this.addVersion(req.id, req.markdown, 0, req.title);
				return { document: this.stored(req.id).doc };
			},
			restoreKbVersion: (req) => {
				this.gate(true);
				const d = this.stored(req.id);
				if (req.baseVersion !== d.doc.version) throw new ConnectError(`kb_conflict: the document changed; current_version=${d.doc.version}`, Code.Aborted);
				const old = d.versions.find((v) => v.version === req.version);
				if (old === undefined) throw new ConnectError("kb_not_found: no such version", Code.NotFound);
				this.addVersion(req.id, old.markdown, 0, old.title);
				const last = d.versions[d.versions.length - 1];
				if (last !== undefined) {
					last.via = "restore";
					last.restoredFrom = req.version;
				}
				return { document: this.stored(req.id).doc };
			},
			getKbMemory: () => {
				this.gate();
				const topics = this.topics.flatMap((t) => {
					const d = this.docs.get(t.id);
					if (d === undefined || d.doc.deletedAt !== 0n) return [];
					const facts = d.markdown.split("\n").filter((l) => l.startsWith("- "));
					return [{ document: d.doc, summary: facts.slice(-2).map((f) => f.slice(2)).join(" · "), chatId: BigInt(t.chatId), sensitive: t.sensitive, items: facts.length, repo: t.repo, machine: t.machine }];
				});
				return { paused: this.memoryPaused, sensitive: this.memorySensitive, topics };
			},
			setKbMemorySettings: (req) => {
				this.gate(true);
				if (req.paused !== undefined) this.memoryPaused = req.paused;
				if (req.sensitive !== undefined) this.memorySensitive = req.sensitive;
				return { paused: this.memoryPaused, sensitive: this.memorySensitive };
			},
			undoKbMemory: (req) => {
				this.gate(true);
				const id = this.undos.get(req.token);
				if (id === undefined) throw new ConnectError("kb_not_found: no such undo", Code.NotFound);
				this.undos.delete(req.token);
				this.moveToTrash(id);
				return { documentId: id, trashed: true };
			},
			listKbIntelSources: () => {
				this.gate();
				this.calls.push("intelSources");
				return { list: this.intelList() };
			},
			setKbIntelSource: (req) => {
				this.gate(true);
				this.calls.push(`intelSource:${req.chatId}:${req.on}`);
				if (!req.on) this.intelSources = this.intelSources.filter((s) => s.chatId !== req.chatId);
				else if (this.intelHidden.has(req.chatId)) throw new ConnectError("kb_invalid: the chat is hidden from AI", Code.InvalidArgument);
				else if (!this.intelSources.some((s) => s.chatId === req.chatId))
					this.intelSources.push({ chatId: req.chatId, title: req.title, app: req.app, state: KbIntelSourceState.OK, createdAt: BigInt(FAKE_NOW) });
				return { list: this.intelList() };
			},
			setKbIntelReader: (req) => {
				this.gate(true);
				this.calls.push(`intelReader:${req.machineId}`);
				this.intelReader = req.machineId === 0n ? null : { machineId: req.machineId, name: `m${req.machineId}`, chosenAt: BigInt(FAKE_NOW) };
				return { list: this.intelList() };
			},
			getArchSources: () => {
				this.gate();
				this.calls.push("archSources");
				return { list: this.archList() };
			},
			addArchSource: (req) => {
				this.gate(true);
				this.calls.push(`archAdd:${req.kind}:${req.ref}:${req.title}`);
				if (this.archAddRefusal !== null) throw new ConnectError(`kb_invalid: kb: invalid: ${this.archAddRefusal}`, Code.InvalidArgument);
				if (req.kind === KbArchSourceKind.UNSPECIFIED || (req.kind === KbArchSourceKind.TELEGRAM && !/^[a-z][a-z0-9_]{3,31}$/.test(req.ref)))
					throw new ConnectError("kb_invalid: kb: invalid: ref is not a valid telegram reference", Code.InvalidArgument);
				const id = BigInt(this.archSources.length + 100);
				this.archSources.push({ id, kind: req.kind, ref: req.ref, title: req.title, state: KbArchSourceState.TRIAL, addedByOwner: true, trialSince: BigInt(FAKE_NOW), createdAt: BigInt(FAKE_NOW) });
				return { list: this.archList() };
			},
			overrideArchSource: (req) => {
				this.gate(true);
				this.calls.push(`archOverride:${req.id}:${KbArchDecision[req.decision]}`);
				const source = this.archSources.find((s) => s.id === req.id);
				if (source === undefined) throw new ConnectError("kb_not_found: no such source", Code.NotFound);
				source.state = req.decision === KbArchDecision.APPROVE ? KbArchSourceState.TRIAL : req.decision === KbArchDecision.REJECT ? KbArchSourceState.REJECTED : KbArchSourceState.DROPPED;
				source.decidedBy = KbArchDecider.OWNER;
				source.hasDecisionP = false;
				source.decisionReason = "";
				source.decidedAt = BigInt(FAKE_NOW);
				return { list: this.archList() };
			},
			setArchReader: (req) => {
				this.gate(true);
				this.calls.push(`archReader:${req.machineId}`);
				this.archReader = req.machineId === 0n ? null : { machineId: req.machineId, name: `m${req.machineId}`, chosenAt: BigInt(FAKE_NOW) };
				return { list: this.archList() };
			},
			setArchKeywords: (req) => {
				this.gate(true);
				this.calls.push(`archKeywords:${req.keywords.join("|")}`);
				if (req.keywords.length > 30) throw new ConnectError("kb_invalid: at most 30 keywords", Code.InvalidArgument);
				this.archKeywords = [...req.keywords];
				return { list: this.archList() };
			},
			listKbMemorySyncMachines: () => {
				this.gate();
				this.calls.push("memorySyncMachines");
				return { machines: this.syncMachines.map((m) => create(KbMemorySyncMachineSchema, m)) };
			},
			forgetKbMemory: () => {
				this.gate(true);
				let trashed = 0;
				for (const t of this.topics) {
					if (this.docs.get(t.id)?.doc.deletedAt === 0n) {
						this.moveToTrash(t.id);
						trashed++;
					}
				}
				return { trashed };
			},
			getKbFileUrl: (req) => {
				this.gate();
				this.calls.push(`fileUrl:${req.fileId}:${req.inline ? "inline" : "download"}`);
				if (req.inline) {
					const file = [...this.docs.values()].find((d) => d.doc.file?.id === req.fileId)?.doc.file;
					if (file?.pdfCheck !== "safe") throw new ConnectError("kb_pdf_blocked: this PDF is not shown in the browser", Code.FailedPrecondition);
					return { url: this.inlinePdfUrl(req.fileId), expiresAt: BigInt(FAKE_NOW + 300) };
				}
				return { url: `https://media.example/kb/d/${req.fileId}`, expiresAt: BigInt(FAKE_NOW + 300) };
			},
			getKbFileText: (req) => {
				this.gate();
				this.calls.push(`fileText:${req.fileId}`);
				const text = this.fileTexts.get(req.fileId) ?? "";
				return { text, state: { state: "done", status: text === "" ? "no-text" : "complete", missing: [] } };
			},
		});
	}
}
