// Edits not yet on the server, kept in this browser per account: what the
// editor saves before the server has it, so a closed tab, a lost network or a
// conflict never loses a change. Every draft belongs to the account that
// wrote it; the editor only reads the drafts of the signed-in account, and
// sends them only once the server confirms the session is that account
// (kb-autosave.ts), so a draft never reaches another account.
//
// IndexedDB holds them; a browser without it (some private modes) keeps them
// in localStorage, and one that keeps neither keeps them for the tab only.

/** A document's text as the user left it. */
export interface KbDraft {
	readonly userId: number;
	/** The document's id, or "new:<op id>" for a note not created yet. */
	readonly key: string;
	/** "" until the note exists on the server. */
	readonly documentId: string;
	/** The version the text was made from; 0 for a new note. */
	readonly baseVersion: number;
	readonly title: string;
	readonly markdown: string;
	/** A new note's collection ("" at the top level). */
	readonly collectionId: string;
	/** The operation id of sending this text: a retry of the same text reuses it. */
	readonly opId: string;
	/** Milliseconds since the epoch. */
	readonly updatedAt: number;
}

export interface DraftStore {
	get(userId: number, key: string): Promise<KbDraft | null>;
	list(userId: number): Promise<KbDraft[]>;
	put(draft: KbDraft): Promise<void>;
	remove(userId: number, key: string): Promise<void>;
}

const DB_NAME = "kb-drafts";
const STORE = "drafts";
const LOCAL_PREFIX = "kb:draft:";

export function newDraftKey(opId: string): string {
	return `new:${opId}`;
}

function isDraft(value: unknown): value is KbDraft {
	if (typeof value !== "object" || value === null) return false;
	const v = value as Record<string, unknown>;
	return (
		typeof v.userId === "number" &&
		typeof v.key === "string" &&
		typeof v.documentId === "string" &&
		typeof v.baseVersion === "number" &&
		typeof v.title === "string" &&
		typeof v.markdown === "string" &&
		typeof v.collectionId === "string" &&
		typeof v.opId === "string" &&
		typeof v.updatedAt === "number"
	);
}

function request<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
	});
}

function done(tx: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
		tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
	});
}

class IdbDrafts implements DraftStore {
	private db: Promise<IDBDatabase> | null = null;

	constructor(private readonly factory: IDBFactory) {}

	private open(): Promise<IDBDatabase> {
		this.db ??= new Promise<IDBDatabase>((resolve, reject) => {
			const req = this.factory.open(DB_NAME, 1);
			req.onupgradeneeded = () => {
				const store = req.result.createObjectStore(STORE, { keyPath: ["userId", "key"] });
				store.createIndex("user", "userId");
			};
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
			req.onblocked = () => reject(new Error("IndexedDB open blocked"));
		}).catch((err: unknown) => {
			this.db = null;
			throw err;
		});
		return this.db;
	}

	async get(userId: number, key: string): Promise<KbDraft | null> {
		const db = await this.open();
		const value: unknown = await request(db.transaction(STORE).objectStore(STORE).get([userId, key]));
		return isDraft(value) ? value : null;
	}

	async list(userId: number): Promise<KbDraft[]> {
		const db = await this.open();
		const values: unknown[] = await request(db.transaction(STORE).objectStore(STORE).index("user").getAll(userId));
		return values.filter(isDraft).sort((a, b) => b.updatedAt - a.updatedAt);
	}

	async put(draft: KbDraft): Promise<void> {
		const db = await this.open();
		const tx = db.transaction(STORE, "readwrite");
		tx.objectStore(STORE).put(draft);
		await done(tx);
	}

	async remove(userId: number, key: string): Promise<void> {
		const db = await this.open();
		const tx = db.transaction(STORE, "readwrite");
		tx.objectStore(STORE).delete([userId, key]);
		await done(tx);
	}
}

/** One entry per draft in a Storage (localStorage, or a map in memory). */
class StorageDrafts implements DraftStore {
	constructor(private readonly storage: Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">) {}

	private name(userId: number, key: string): string {
		return `${LOCAL_PREFIX}${userId}:${key}`;
	}

	private read(name: string): KbDraft | null {
		try {
			const value: unknown = JSON.parse(this.storage.getItem(name) ?? "null");
			return isDraft(value) ? value : null;
		} catch {
			return null;
		}
	}

	get(userId: number, key: string): Promise<KbDraft | null> {
		return Promise.resolve(this.read(this.name(userId, key)));
	}

	list(userId: number): Promise<KbDraft[]> {
		const prefix = `${LOCAL_PREFIX}${userId}:`;
		const out: KbDraft[] = [];
		for (let i = 0; i < this.storage.length; i++) {
			const name = this.storage.key(i);
			if (name?.startsWith(prefix) !== true) continue;
			const draft = this.read(name);
			if (draft !== null && draft.userId === userId) out.push(draft);
		}
		return Promise.resolve(out.sort((a, b) => b.updatedAt - a.updatedAt));
	}

	put(draft: KbDraft): Promise<void> {
		try {
			this.storage.setItem(this.name(draft.userId, draft.key), JSON.stringify(draft));
			return Promise.resolve();
		} catch (err) {
			return Promise.reject(err instanceof Error ? err : new Error("storage full"));
		}
	}

	remove(userId: number, key: string): Promise<void> {
		this.storage.removeItem(this.name(userId, key));
		return Promise.resolve();
	}
}

/** A Storage held in memory, for a browser that keeps nothing. */
function memoryStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length"> {
	const map = new Map<string, string>();
	return {
		getItem: (k) => map.get(k) ?? null,
		setItem: (k, v) => void map.set(k, v),
		removeItem: (k) => void map.delete(k),
		key: (i) => [...map.keys()][i] ?? null,
		get length() {
			return map.size;
		},
	};
}

const listeners = new Set<() => void>();

/** Tells the screens showing a count of drafts that one was kept or dropped. */
class Notifying implements DraftStore {
	constructor(private readonly inner: DraftStore) {}

	get(userId: number, key: string): Promise<KbDraft | null> {
		return this.inner.get(userId, key);
	}

	list(userId: number): Promise<KbDraft[]> {
		return this.inner.list(userId);
	}

	async put(draft: KbDraft): Promise<void> {
		const known = (await this.inner.get(draft.userId, draft.key)) !== null;
		await this.inner.put(draft);
		if (!known) emit();
	}

	async remove(userId: number, key: string): Promise<void> {
		await this.inner.remove(userId, key);
		emit();
	}
}

function emit(): void {
	for (const listener of listeners) listener();
}

/** Calls `listener` when a draft appears or goes; returns the way to stop. */
export function onDraftsChange(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

let shared: DraftStore | null = null;

/** The drafts of this browser. */
export function draftStore(): DraftStore {
	if (shared !== null) return shared;
	if (typeof indexedDB !== "undefined") shared = new Notifying(new IdbDrafts(indexedDB));
	else {
		let storage: Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;
		try {
			storage = window.localStorage;
		} catch {
			storage = memoryStorage();
		}
		shared = new Notifying(new StorageDrafts(storage));
	}
	return shared;
}

/** Tests and the visual harness use a store of their own. */
export function setDraftStore(store: DraftStore | null): void {
	shared = store === null ? null : new Notifying(store);
}

/** A store in memory (tests, and the visual harness). */
export function memoryDrafts(): DraftStore {
	return new StorageDrafts(memoryStorage());
}

/** One file holding the drafts, to keep them outside the browser before signing out. */
export function draftsFile(drafts: readonly KbDraft[], untitled: string): Blob {
	const parts = drafts.map((d) => {
		const title = d.title.trim() === "" ? untitled : d.title.trim();
		return `# ${title}\n\n${d.markdown.trim()}\n`;
	});
	return new Blob([parts.join("\n---\n\n")], { type: "text/markdown;charset=utf-8" });
}
