// The Knowledge Base as the screens see it (KbService, ADR 0035): plain
// types and the calls they make. The Connect implementation (kb-client.ts)
// maps the wire messages onto these, so no screen reads a protobuf type.

export type KbScope = "personal" | "library";
export type KbSearchScope = "personal" | "library" | "all";
export type KbKind = "note" | "process" | "file" | "lab" | "web" | "journey";

/** Where the knowledge base moves from the previous app into Chat; see KbState in kb.proto. */
export type KbStateName = "unknown" | "legacy" | "frozen" | "chat-read" | "chat";

export interface KbStatus {
	readonly state: KbStateName;
	/** A restore holds the knowledge base: no writes. */
	readonly hold: boolean;
	readonly readable: boolean;
	readonly writable: boolean;
	readonly filesEnabled: boolean;
	readonly maxFileBytes: number;
	readonly trashDays: number;
	/** Origin of the Office editor embedded to view and edit Office files; "" when none is configured. */
	readonly officeOrigin: string;
	/** Origin of the share site where /d/<id> and /l/<token> open; "" while it is off. */
	readonly shareOrigin: string;
}

/** How long a new secret link lasts. */
export type KbShareExpiry = "none" | "7d" | "30d";

/** The live secret link of a document: never its token, shown once when made. */
export interface KbShareLink {
	readonly last4: string;
	readonly createdAt: number;
	/** 0: it never expires. */
	readonly expiresAt: number;
}

/** How the user's document is shared now. */
export interface KbShare {
	readonly isPublic: boolean;
	readonly indexable: boolean;
	readonly link: KbShareLink | null;
	/** A topic of the user's AI memory, which may hold sensitive facts: warn before sharing it. */
	readonly inMemory: boolean;
}

export interface KbFileText {
	/** queued, running, done or failed. */
	readonly state: string;
	/** complete, partial, no-text, …; empty while queued. */
	readonly status: string;
	readonly missing: readonly string[];
}

export interface KbFile {
	readonly id: string;
	readonly documentId: string;
	readonly name: string;
	readonly mime: string;
	readonly size: number;
	readonly createdAt: number;
	readonly text: KbFileText | null;
	/**
	 * For a PDF, whether the browser may show it itself: "safe" (nothing in it
	 * runs or starts by itself), "active" or "unknown"; "" for any other file
	 * and for a PDF the server has not checked yet.
	 */
	readonly pdfCheck: string;
}

/** The text extracted from a file, read where the file itself is not shown. */
export interface KbFileTextView {
	readonly text: string;
	readonly state: KbFileText | null;
}

/** The Office editor's save of a stored file, as the next version of its document. */
export interface KbFileVersion {
	readonly documentId: string;
	/** The version the editor opened. */
	readonly baseVersion: number;
	readonly file: File;
	readonly opId: string;
}

/**
 * How secret a document is: public may be published or shared by link,
 * normal is private but may get a link, confidential is read by its owner
 * only (never published nor shared).
 */
export type KbClassification = "public" | "normal" | "confidential";

export const KB_CLASSIFICATIONS: readonly KbClassification[] = ["public", "normal", "confidential"];

/** The crystal the owner's machine chose for a root branch of the topic tree. */
export interface KbTopicArt {
	readonly branch: string;
	readonly crystal: string;
}

export interface KbDocument {
	readonly id: string;
	readonly ownerId: number;
	readonly scope: KbScope;
	/** The system collection it is in (a memory topic or «AI ghi»); "" for every other document. */
	readonly collectionId: string;
	readonly title: string;
	readonly kind: KbKind;
	readonly lang: string;
	/** Documents that translate each other share it; "" alone. */
	readonly translationGroupId: string;
	readonly isPublic: boolean;
	readonly indexable: boolean;
	/** Hidden from AI by itself; a hidden system collection above it or its source chat may hide it too. */
	readonly hiddenFromAi: boolean;
	readonly authorName: string;
	readonly sortOrder: number;
	readonly version: number;
	readonly tags: readonly string[];
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly deletedAt: number;
	readonly purgeAt: number;
	readonly file: KbFile | null;
	/** "human", or the source the owner's machine captured it from (ai_chat, ai_session, work_group, intel_digest, arch_digest). */
	readonly origin: string;
	/** The model that wrote a capture; "" when unknown or written by a person. */
	readonly aiModel: string;
	/** The capture's confidence, 0 to 1; 0 for a person's document. */
	readonly confidence: number;
	/** Who may read it: the Advisor chooses, the owner may override. */
	readonly classification: KbClassification;
	/** Who chose the classification: "advisor", "owner", or "" while it is the default. */
	readonly classificationBy: string;
}

export interface KbCollection {
	readonly id: string;
	/** "" at the top level. */
	readonly parentId: string;
	readonly name: string;
	readonly sortOrder: number;
	readonly hiddenFromAi: boolean;
	/** "memory" for the AI memory (its topics sit under it), "ai_inbox" for «AI ghi»; "" for a collection under one of them. */
	readonly purpose: string;
	readonly createdAt: number;
	readonly updatedAt: number;
}

/** One end of a [[ ]] link; documentId "" when the user may not read it. */
export interface KbLinkRef {
	readonly documentId: string;
	readonly title: string;
	/** An outgoing link's text between [[ and ]] as the document writes it; "" on a backlink. */
	readonly written: string;
}

/** One saved version, without its text. */
export interface KbVersionInfo {
	readonly version: number;
	readonly title: string;
	readonly authorId: number;
	/** editor, restore, import, api, translation. */
	readonly via: string;
	readonly aiMade: boolean;
	readonly summary: string;
	/** The version it restored; 0 otherwise. */
	readonly restoredFrom: number;
	readonly createdAt: number;
}

export interface KbVersion {
	readonly info: KbVersionInfo;
	readonly markdown: string;
}

/** A new note to create, or a new version of one made from baseVersion. */
export interface KbNewDocument {
	readonly title: string;
	readonly markdown: string;
	readonly lang: string;
	readonly opId: string;
}

export interface KbEdit {
	readonly id: string;
	readonly baseVersion: number;
	readonly title: string;
	readonly markdown: string;
	readonly opId: string;
}

export interface KbMemoryTopic {
	readonly document: KbDocument;
	/** The newest facts on one line. */
	readonly summary: string;
	/** The chat it belongs to; 0 for every chat. */
	readonly chatId: number;
	readonly sensitive: boolean;
	readonly items: number;
	/** The repository (host/owner/name, lower case) it is true of; "" for every repository. */
	readonly repo: string;
	/** The machine it is true of; "" for every machine. */
	readonly machine: string;
}

/** One machine syncing the memory (ADR 0040). Times are Unix seconds, 0 for a stage it never reported. */
export interface KbMemorySyncMachine {
	readonly machine: string;
	/** The AI tools it syncs: claude, codex, antigravity… */
	readonly tools: readonly string[];
	readonly harvestedAt: number;
	/** Facts it sent at its last harvest. */
	readonly harvested: number;
	readonly renderedAt: number;
	/** Topics it wrote at its last render. */
	readonly rendered: number;
	readonly consolidatedAt: number;
	/** Changes it made at its last tidy-up. */
	readonly changes: number;
	/** A short code of its last failure (no_ai…); "" when the last stage went well. */
	readonly error: string;
	readonly seenAt: number;
	/** It holds the tidy-up lease now. */
	readonly lease: boolean;
}

export interface KbMemorySettings {
	readonly paused: boolean;
	readonly sensitive: boolean;
}

export interface KbMemory extends KbMemorySettings {
	readonly topics: readonly KbMemoryTopic[];
}

export interface KbChatSource {
	readonly chatId: number;
	readonly seq: number;
	readonly savedAt: number;
}

export interface KbDocumentView {
	readonly document: KbDocument;
	readonly markdown: string;
	readonly outgoing: readonly KbLinkRef[];
	readonly backlinks: readonly KbLinkRef[];
	readonly sources: readonly KbChatSource[];
	/** Image address as the markdown writes it → short-lived URL, for display only. */
	readonly imageUrls: Readonly<Record<string, string>>;
}

export interface KbSnippetPart {
	readonly text: string;
	readonly match: boolean;
}

export interface KbSearchHit {
	readonly document: KbDocument;
	readonly anchor: string;
	readonly heading: string;
	readonly snippet: readonly KbSnippetPart[];
	readonly exact: boolean;
}

export interface KbSearchResult {
	readonly hits: readonly KbSearchHit[];
	/** 0 on the last page. */
	readonly nextOffset: number;
	/** «Có phải bạn muốn tìm…»: set only when nothing matched. */
	readonly suggestion: string;
	/** «Kết quả gần đúng»: first page only, documents with some but not all of the words. */
	readonly near: readonly KbSearchHit[];
}

/** How a search by meaning ended (kb.proto KbMeaningState); hits only with ok. */
export type KbMeaningState = "ok" | "machine_off" | "no_answer" | "no_permission" | "failed";

export interface KbMeaningResult {
	readonly state: KbMeaningState;
	readonly hits: readonly KbSearchHit[];
}

/** A saved file, or the copies of the same bytes the user already stores (nothing was saved then). */
export interface KbSaved {
	readonly document: KbDocument | null;
	readonly duplicates: readonly KbFile[];
}

export interface SaveFromMessage {
	readonly chatId: number;
	readonly seq: number;
	readonly file: boolean;
	readonly title: string;
	readonly keepDuplicate: boolean;
	readonly opId: string;
}

export interface UploadRequest {
	readonly file: File;
	readonly hiddenFromAi: boolean;
	readonly keepDuplicate: boolean;
	readonly opId: string;
	/** Bytes sent so far, as a share of the file (0–100). */
	readonly onProgress: (percent: number) => void;
	readonly signal: AbortSignal;
}

/** A plugin of the user's AI kit («Bộ AI», ADR 0050). Times are Unix seconds. */
export interface KbAiKitPlugin {
	readonly name: string;
	/** global (every repository) or repo (the one in `repo`). */
	readonly scope: string;
	readonly repo: string;
	readonly description: string;
	/** The latest approved version; "" for a plugin never approved. */
	readonly latestVersion: string;
	/** approved or published; "" with no latest version. */
	readonly latestStatus: string;
	/** Proposals waiting, for a machine's checks or for the user. */
	readonly pending: number;
	readonly deleted: boolean;
	readonly updatedAt: number;
}

/** A version or a proposal of a plugin. Times are Unix seconds, 0 when not reached. */
export interface KbAiKitVersion {
	readonly id: number;
	readonly name: string;
	/** x.y.z once approved; "" for a proposal or a rejected one. */
	readonly version: string;
	/** proposed, rejected, approved or published. */
	readonly status: string;
	readonly files: number;
	readonly baseVersion: string;
	/** patch, minor or major. */
	readonly bump: string;
	readonly summary: string;
	readonly proposedBy: string;
	/** The checking machine's report, parsed; null while no machine checked it (or it is not an object). */
	readonly checkReport: Readonly<Record<string, unknown>> | null;
	readonly reviewedBy: string;
	/** jev, owner or rollback; "" when undecided or rejected by a failed check. */
	readonly decision: string;
	/** Jev's answer as the machine recorded it; null when Jev was not asked. */
	readonly jev: Readonly<Record<string, unknown>> | null;
	readonly reason: string;
	readonly rollbackOf: string;
	readonly proposedAt: number;
	readonly decidedAt: number;
	readonly publishedAt: number;
}

/** A file of a plugin version: a text file with its text, a binary one by its size only. */
export interface KbAiKitFile {
	/** Relative to the plugin's root, with / between parts. */
	readonly path: string;
	readonly executable: boolean;
	readonly size: number;
	readonly binary: boolean;
	readonly text: string;
}

/** A version or a proposal with its files. */
export interface KbAiKitFiles {
	readonly version: KbAiKitVersion;
	readonly files: readonly KbAiKitFile[];
}

/** What one machine last said it runs. */
export interface KbAiKitMachine {
	readonly machine: string;
	/** The machine's report, parsed; null when it is not an object. */
	readonly report: Readonly<Record<string, unknown>> | null;
	readonly reportedAt: number;
	/** The machine holds a live publish lease. */
	readonly publisher: boolean;
}

/**
 * Why a call failed: the code word of a refusal (kb.proto), "network" when
 * the server could not be reached, "canceled" when the user stopped it,
 * "other" for anything else.
 */
export type KbErrorKind =
	| "disabled"
	| "closed"
	| "not_found"
	| "forbidden"
	| "conflict"
	| "invalid"
	| "op_reused"
	| "unsupported_type"
	| "wrong_content"
	| "encrypted"
	| "unsafe_archive"
	| "too_large"
	| "storage_full"
	| "files_off"
	| "no_file"
	| "duplicate"
	| "undo_expired"
	| "undo_used"
	| "undo_stale"
	| "pdf_blocked"
	| "confidential"
	| "kit_changed"
	| "kit_not_pending"
	| "network"
	| "canceled"
	| "other";

export class KbError extends Error {
	readonly kind: KbErrorKind;
	constructor(kind: KbErrorKind, message: string = kind) {
		super(message);
		this.name = "KbError";
		this.kind = kind;
	}

	/** For a conflict: the document's version now (the message ends with current_version=<n>); 0 when not told. */
	get currentVersion(): number {
		const n = /current_version=(\d+)/.exec(this.message)?.[1];
		return n === undefined ? 0 : Number(n);
	}
}

export function kbErrorKind(err: unknown): KbErrorKind {
	return err instanceof KbError ? err.kind : "other";
}

export interface KbApi {
	status(): Promise<KbStatus>;
	documents(): Promise<readonly KbDocument[]>;
	/** The system collections: the memory with its topics, and «AI ghi». */
	collections(): Promise<readonly KbCollection[]>;
	pins(): Promise<readonly KbDocument[]>;
	trash(): Promise<readonly KbDocument[]>;
	document(id: string): Promise<KbDocumentView>;
	search(query: string, scope: KbSearchScope, offset: number): Promise<KbSearchResult>;
	/** Search by meaning on the user's AI machine (at most about 4 s); asked beside search, never waited for. */
	searchByMeaning(query: string, scope: KbSearchScope): Promise<KbMeaningResult>;
	setPinned(id: string, pinned: boolean, opId: string): Promise<void>;
	/** Replaces the tags of the user's document (the server trims and drops repeats). */
	setTags(id: string, tags: readonly string[], opId: string): Promise<KbDocument>;
	/** Tags the user uses elsewhere whose words are all in this document; asked by a click, no AI. */
	suggestTags(id: string): Promise<readonly string[]>;
	trashDocument(id: string, opId: string): Promise<KbDocument>;
	restoreDocument(id: string, opId: string): Promise<KbDocument>;
	purgeDocument(id: string, opId: string): Promise<void>;
	/** Sets the classification of the user's document by hand; confidential takes its publication and links away. */
	setClassification(id: string, classification: KbClassification, opId: string): Promise<KbDocument>;
	/** The crystal of each root branch of the topic tree. */
	topicArt(): Promise<readonly KbTopicArt[]>;
	setDocumentHidden(id: string, hidden: boolean, opId: string): Promise<KbDocument>;
	/** Hides a system collection and all in it from AI; hiding «AI ghi» also stops AI writing into it. */
	setCollectionHidden(id: string, hidden: boolean, opId: string): Promise<KbCollection>;
	saveFromMessage(request: SaveFromMessage): Promise<KbSaved>;
	upload(request: UploadRequest): Promise<KbSaved>;
	/** A short-lived URL of a file; `inline`, one the browser shows in place (a PDF checked safe only, pdf_blocked otherwise). */
	fileUrl(fileId: string, inline?: boolean): Promise<string>;
	fileText(fileId: string): Promise<KbFileTextView>;
	/** Stores the editor's file as the next version of its document (conflict when another version came since). */
	uploadVersion(request: KbFileVersion): Promise<KbSaved>;
	share(id: string): Promise<KbShare>;
	/** Publishes the document or takes it back (which also stops its link); indexable only when public. */
	setPublication(id: string, isPublic: boolean, indexable: boolean, opId: string): Promise<KbShare>;
	/** Makes the document's secret link, replacing the one it had; the token is here only. */
	createShareLink(id: string, expiry: KbShareExpiry): Promise<{ readonly token: string; readonly share: KbShare }>;
	revokeShareLink(id: string, opId: string): Promise<KbShare>;
	versions(id: string): Promise<readonly KbVersionInfo[]>;
	version(id: string, version: number): Promise<KbVersion>;
	createDocument(request: KbNewDocument): Promise<KbDocument>;
	editDocument(request: KbEdit): Promise<KbDocument>;
	restoreVersion(id: string, version: number, baseVersion: number, opId: string): Promise<KbDocument>;
	memory(): Promise<KbMemory>;
	setMemorySettings(change: Partial<KbMemorySettings>, opId: string): Promise<KbMemorySettings>;
	/** Takes back one memory write by the token of its link; whether the topic it made went to the trash. */
	undoMemory(token: string, opId: string): Promise<{ readonly documentId: string; readonly trashed: boolean }>;
	forgetMemory(opId: string): Promise<number>;
	/** The machines syncing the memory, as they last reported. */
	memorySyncMachines(): Promise<readonly KbMemorySyncMachine[]>;
	/** The plugins of the user's AI kit, by name. */
	aiKit(): Promise<readonly KbAiKitPlugin[]>;
	/** One plugin's versions and proposals, the newest first. */
	aiKitHistory(name: string): Promise<readonly KbAiKitVersion[]>;
	/** Approves a proposal a machine checked and left waiting, or rejects it (a reason is required). */
	decideAiKit(id: number, approve: boolean, reason: string, opId: string): Promise<KbAiKitVersion>;
	/** A version or a proposal, whatever its state, with its files. */
	aiKitFiles(id: number): Promise<KbAiKitFiles>;
	/** Brings back an older approved version's files under a new number. */
	rollbackAiKit(name: string, toVersion: string, opId: string): Promise<KbAiKitVersion>;
	/** What each machine last said it runs, the latest first. */
	aiKitMachines(): Promise<readonly KbAiKitMachine[]>;
	/** The account the session belongs to now (0 when signed out): drafts are never sent for another. */
	sessionUserId(): Promise<number>;
}

/** A fresh op_id for one user action: the same action sent again (a retry) reuses it. */
export function newOpId(): string {
	return typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
