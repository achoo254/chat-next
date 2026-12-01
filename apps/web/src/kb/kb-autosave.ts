// Saving a document while it is edited. Every change is kept first in this
// browser (kb-drafts.ts), then sent made from the version it started from
// (base_version), with one operation id per text sent: a retry of the same
// text after a cut network never writes twice. The server refusing the base
// (kb_conflict) stops sending: nothing is overwritten, and the editor shows
// both texts to merge. Nothing is sent before the server confirms that the
// session belongs to the account the draft was written by, again after the
// network comes back and whenever the tab is shown again: another tab may
// have signed in as someone else meanwhile.
import { KbError, newOpId, type KbApi, type KbDocument, type KbErrorKind } from "./kb-api.ts";
import { newDraftKey, type DraftStore, type KbDraft } from "./kb-drafts.ts";

export type SaveState =
	/** The server holds the text shown. */
	| { readonly kind: "saved" }
	/** Changes wait in this browser (to be sent, or no network). */
	| { readonly kind: "local"; readonly offline: boolean }
	| { readonly kind: "saving" }
	/** The document changed elsewhere since base_version; nothing was written. */
	| { readonly kind: "conflict"; readonly current: number }
	/** The session is another account's now: nothing is sent. */
	| { readonly kind: "wrong-account" }
	/** The server refused the text (read-only now, gone, too long…); it stays here. */
	| { readonly kind: "refused"; readonly error: KbErrorKind };

export interface SaverOptions {
	readonly api: KbApi;
	readonly store: DraftStore;
	readonly userId: number;
	/** The document, or null for a new note. */
	readonly document: KbDocument | null;
	/** What the editor opens with: the document's text, or a draft's. */
	readonly title: string;
	readonly markdown: string;
	/** The version the opening text was made from (a draft may be older than the document). */
	readonly baseVersion: number;
	/** The text the server holds at baseVersion, to tell a change from the opening text. */
	readonly serverTitle: string;
	readonly serverMarkdown: string;
	/** A new note's collection and language. */
	readonly collectionId: string;
	readonly lang: string;
	/** The draft key the text came from (a new note's), when it came from one. */
	readonly draftKey?: string | undefined;
	readonly onState: (state: SaveState) => void;
	/** A version the server wrote (a new note's first, or an edit). */
	readonly onSaved: (document: KbDocument) => void;
	/** Milliseconds; tests shorten them. */
	readonly draftDelay?: number;
	readonly sendDelay?: number;
	readonly retryDelay?: number;
}

interface Text {
	readonly title: string;
	readonly markdown: string;
}

const same = (a: Text, b: Text) => a.title === b.title && a.markdown === b.markdown;

export class DocumentSaver {
	private documentId: string;
	private base: number;
	private server: Text;
	private text: Text;
	private key: string;
	/** The operation id that creates a new note: the one of its draft key. */
	private readonly createOp: string;
	private opId: string;
	/** The text the current opId was used for. */
	private opText: Text | null = null;
	private verified = false;
	private sending: Promise<void> | null = null;
	private stopped = false;
	private draftTimer: ReturnType<typeof setTimeout> | null = null;
	private sendTimer: ReturnType<typeof setTimeout> | null = null;
	private state: SaveState;

	constructor(private readonly o: SaverOptions) {
		this.documentId = o.document?.id ?? "";
		this.base = o.baseVersion;
		this.server = { title: o.serverTitle, markdown: o.serverMarkdown };
		this.text = { title: o.title, markdown: o.markdown };
		this.opId = newOpId();
		this.key = o.draftKey ?? (this.documentId === "" ? newDraftKey(newOpId()) : this.documentId);
		this.createOp = this.key.startsWith("new:") ? this.key.slice("new:".length) : newOpId();
		this.state = same(this.text, this.server) && this.documentId !== "" ? { kind: "saved" } : { kind: "local", offline: false };
		if (o.document !== null && o.document.version !== o.baseVersion) this.state = { kind: "conflict", current: o.document.version };
	}

	/** The draft key, which a new note keeps until it exists. */
	get draftKey(): string {
		return this.key;
	}

	get baseVersion(): number {
		return this.base;
	}

	current(): SaveState {
		return this.state;
	}

	private set(state: SaveState): void {
		this.state = state;
		this.o.onState(state);
	}

	/** The editor changed the text: keep it here soon, send it a little later. */
	change(title: string, markdown: string): void {
		const next = { title, markdown };
		if (same(next, this.text)) return;
		this.text = next;
		if (this.state.kind === "saved") this.set({ kind: "local", offline: false });
		this.schedule(this.o.draftDelay ?? 400, this.o.sendDelay ?? 1500);
	}

	private schedule(draftIn: number, sendIn: number): void {
		if (this.stopped) return;
		if (this.draftTimer === null) this.draftTimer = setTimeout(() => void this.keepDraft(), draftIn);
		if (this.sendTimer !== null) clearTimeout(this.sendTimer);
		this.sendTimer = setTimeout(() => void this.send(), sendIn);
	}

	/** Writes the draft now. */
	async keepDraft(): Promise<void> {
		if (this.draftTimer !== null) clearTimeout(this.draftTimer);
		this.draftTimer = null;
		if (same(this.text, this.server) && this.documentId !== "") {
			await this.o.store.remove(this.o.userId, this.key).catch(() => undefined);
			return;
		}
		const draft: KbDraft = {
			userId: this.o.userId,
			key: this.key,
			documentId: this.documentId,
			baseVersion: this.base,
			title: this.text.title,
			markdown: this.text.markdown,
			collectionId: this.o.collectionId,
			opId: this.opFor(this.text),
			updatedAt: Date.now(),
		};
		await this.o.store.put(draft);
	}

	/** The operation id for sending text: the same text keeps its id, other text gets a new one. */
	private opFor(text: Text): string {
		if (this.opText === null || !same(this.opText, text)) {
			if (this.opText !== null) this.opId = newOpId();
			this.opText = text;
		}
		return this.opId;
	}

	/** Keeps the draft and sends now (leaving the editor, the network back). */
	async flush(): Promise<void> {
		await this.keepDraft().catch(() => undefined);
		await this.send();
	}

	/** The network came back or the tab was shown again: the session may have changed. */
	recheck(): void {
		this.verified = false;
		if (this.state.kind === "local" || this.state.kind === "wrong-account") void this.send();
	}

	private async verify(): Promise<boolean> {
		if (this.verified) return true;
		const sessionUser = await this.o.api.sessionUserId();
		this.verified = sessionUser === this.o.userId;
		return this.verified;
	}

	/** Sends the text unless the server has it, one request at a time. */
	send(): Promise<void> {
		if (this.sendTimer !== null) clearTimeout(this.sendTimer);
		this.sendTimer = null;
		if (this.sending !== null) {
			return this.sending.then(() => (this.dirty() ? this.send() : undefined));
		}
		if (!this.dirty() || this.stopped || this.state.kind === "conflict") return Promise.resolve();
		this.sending = this.sendOnce().finally(() => {
			this.sending = null;
		});
		return this.sending;
	}

	private dirty(): boolean {
		return this.documentId === "" ? this.text.title.trim() !== "" || this.text.markdown.trim() !== "" : !same(this.text, this.server);
	}

	private async sendOnce(): Promise<void> {
		const text = this.text;
		const opId = this.opFor(text);
		this.set({ kind: "saving" });
		try {
			if (!(await this.verify())) {
				this.set({ kind: "wrong-account" });
				return;
			}
			if (this.documentId === "") {
				// An empty note under the draft's own operation id, then the text as an edit:
				// a retry of the creation is always the same request, whatever was typed since.
				const created = await this.o.api.createDocument({ title: "", markdown: "", collectionId: this.o.collectionId, lang: this.o.lang, opId: this.createOp });
				this.documentId = created.id;
				this.base = created.version;
				this.server = { title: "", markdown: "" };
				// The draft moves under the note's id at once: reopened later, it edits that note.
				const newKey = this.key;
				this.key = created.id;
				await this.keepDraft().catch(() => undefined);
				await this.o.store.remove(this.o.userId, newKey).catch(() => undefined);
				this.o.onSaved(created);
			}
			const doc = await this.o.api.editDocument({ id: this.documentId, baseVersion: this.base, title: text.title, markdown: text.markdown, opId });
			const oldKey = this.key;
			this.documentId = doc.id;
			this.key = doc.id;
			this.base = doc.version;
			this.server = text;
			if (oldKey !== this.key) await this.o.store.remove(this.o.userId, oldKey).catch(() => undefined);
			this.o.onSaved(doc);
			if (same(this.text, text)) {
				await this.o.store.remove(this.o.userId, this.key).catch(() => undefined);
				this.set({ kind: "saved" });
			} else {
				await this.keepDraft().catch(() => undefined);
				this.set({ kind: "local", offline: false });
			}
		} catch (err) {
			const error = err instanceof KbError ? err : new KbError("other");
			if (error.kind === "conflict") this.set({ kind: "conflict", current: error.currentVersion });
			else if (error.kind === "network") {
				this.set({ kind: "local", offline: true });
				if (!this.stopped) this.sendTimer = setTimeout(() => void this.send(), this.o.retryDelay ?? 15_000);
			} else this.set({ kind: "refused", error: error.kind });
		}
	}

	/**
	 * After a conflict: the text is now made from version `version` of the
	 * server, whose text is `server` (a merge, or the other device's text);
	 * sending starts again.
	 */
	rebase(version: number, server: Text, text: Text): Promise<void> {
		this.base = version;
		this.server = server;
		this.text = text;
		this.set(same(text, server) ? { kind: "saved" } : { kind: "local", offline: false });
		return this.flush();
	}

	/** Drops the draft (the user chose the server's text). */
	async discard(): Promise<void> {
		await this.o.store.remove(this.o.userId, this.key).catch(() => undefined);
	}

	stop(): void {
		this.stopped = true;
		if (this.sendTimer !== null) clearTimeout(this.sendTimer);
		this.sendTimer = null;
	}
}
