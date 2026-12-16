// Connect implementation of KbApi (see kb-api.ts). Loaded once the app is
// idle (the switch the sidebar needs) and with the Knowledge screens, never
// with the first chat screen.
import { Code, ConnectError, createClient, type Transport } from "@connectrpc/connect";
import { fromJson, type JsonValue } from "@bufbuild/protobuf";
import {
	KbDocumentKind,
	KbMeaningState,
	KbScope as WireScope,
	KbShareExpiry as WireShareExpiry,
	KbSearchScope as WireSearchScope,
	KbService,
	KbState,
	UploadKbFileResponseSchema,
	type GetKbStatusResponse,
	type KbCollection as WireCollection,
	type KbDocument as WireDocument,
	type KbAIKitVersion as WireAiKitVersion,
	type KbFile as WireFile,
	type KbSearchHit as WireSearchHit,
	type KbShare as WireShare,
	type KbVersionInfo as WireVersionInfo,
} from "@achoo254/chat-proto/kb";
import { UsersService } from "@achoo254/chat-proto/users";
import {
	KbError,
	type KbAiKitVersion,
	type KbApi,
	type KbClassification,
	type KbCollection,
	type KbDocument,
	type KbErrorKind,
	type KbFile,
	type KbKind,
	type KbMeaningState as KbMeaningStateName,
	type KbSaved,
	type KbSearchHit,
	type KbSearchScope,
	type KbShare,
	type KbShareExpiry,
	type KbStateName,
	type KbStatus,
	type KbVersionInfo,
	type UploadRequest,
} from "./kb-api.ts";

/** int64 fields below 2^53 by the API's ID convention (ADR 0001). */
function num(value: bigint): number {
	const n = Number(value);
	return Number.isSafeInteger(n) ? n : 0;
}

const STATES: Readonly<Record<KbState, KbStateName>> = {
	[KbState.UNSPECIFIED]: "unknown",
	[KbState.LEGACY]: "legacy",
	[KbState.FROZEN]: "frozen",
	[KbState.CHAT_READ]: "chat-read",
	[KbState.CHAT]: "chat",
};

const KINDS: Partial<Record<KbDocumentKind, KbKind>> = {
	[KbDocumentKind.NOTE]: "note",
	[KbDocumentKind.PROCESS]: "process",
	[KbDocumentKind.OFFICE]: "file",
	[KbDocumentKind.LAB]: "lab",
	[KbDocumentKind.WEB]: "web",
	[KbDocumentKind.JOURNEY]: "journey",
};

const MEANING_STATES: Readonly<Partial<Record<KbMeaningState, KbMeaningStateName>>> = {
	[KbMeaningState.OK]: "ok",
	[KbMeaningState.MACHINE_OFF]: "machine_off",
	[KbMeaningState.NO_ANSWER]: "no_answer",
	[KbMeaningState.NO_PERMISSION]: "no_permission",
	[KbMeaningState.FAILED]: "failed",
};

function toHits(list: readonly WireSearchHit[]): KbSearchHit[] {
	return list.flatMap((h) =>
		h.document === undefined
			? []
			: [{ document: toDocument(h.document), anchor: h.anchor, heading: h.heading, snippet: h.snippet.map((p) => ({ text: p.text, match: p.match })), exact: h.exact }],
	);
}

const SEARCH_SCOPES: Readonly<Record<KbSearchScope, WireSearchScope>> = {
	personal: WireSearchScope.PERSONAL,
	library: WireSearchScope.LIBRARY,
	all: WireSearchScope.ALL,
};

/** A JSON object the server passes as text (a machine's report, Jev's answer); null when empty or not an object. */
export function jsonObject(text: string): Readonly<Record<string, unknown>> | null {
	if (text === "") return null;
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

function toAiKitVersion(v: WireAiKitVersion): KbAiKitVersion {
	return {
		id: num(v.id),
		name: v.name,
		version: v.version,
		status: v.status,
		files: v.files,
		baseVersion: v.baseVersion,
		bump: v.bump,
		summary: v.summary,
		proposedBy: v.proposedBy,
		checkReport: jsonObject(v.checkReportJson),
		reviewedBy: v.reviewedBy,
		decision: v.decision,
		jev: jsonObject(v.jevJson),
		reason: v.reason,
		rollbackOf: v.rollbackOf,
		proposedAt: num(v.proposedAt),
		decidedAt: num(v.decidedAt),
		publishedAt: num(v.publishedAt),
	};
}

export function toStatus(r: GetKbStatusResponse): KbStatus {
	return {
		state: STATES[r.state] ?? "unknown",
		hold: r.hold,
		readable: r.readable,
		writable: r.writable,
		filesEnabled: r.filesEnabled,
		maxFileBytes: num(r.maxFileBytes),
		trashDays: r.trashDays,
		officeOrigin: r.officeOrigin,
		shareOrigin: r.shareOrigin,
	};
}

const SHARE_EXPIRIES: Readonly<Record<KbShareExpiry, WireShareExpiry>> = {
	none: WireShareExpiry.KB_SHARE_EXPIRY_NONE,
	"7d": WireShareExpiry.KB_SHARE_EXPIRY_7_DAYS,
	"30d": WireShareExpiry.KB_SHARE_EXPIRY_30_DAYS,
};

export function toShare(s: WireShare | undefined): KbShare {
	const link = s?.link;
	return {
		isPublic: s?.isPublic ?? false,
		indexable: s?.indexable ?? false,
		link: link === undefined ? null : { last4: link.last4, createdAt: num(link.createdAt), expiresAt: num(link.expiresAt) },
		inMemory: s?.inMemory ?? false,
	};
}

function toFileText(t: WireFile["text"]): KbFile["text"] {
	return t === undefined ? null : { state: t.state, status: t.status, missing: [...t.missing] };
}

function toFile(f: WireFile): KbFile {
	return {
		id: f.id,
		documentId: f.documentId,
		name: f.name,
		mime: f.mime,
		size: num(f.size),
		createdAt: num(f.createdAt),
		text: toFileText(f.text),
		pdfCheck: f.pdfCheck,
	};
}

/** The server's classification word; anything else reads as the default, normal. */
function classificationOf(word: string): KbClassification {
	return word === "public" || word === "confidential" ? word : "normal";
}

export function toDocument(d: WireDocument): KbDocument {
	return {
		id: d.id,
		ownerId: num(d.ownerId),
		scope: d.scope === WireScope.LIBRARY ? "library" : "personal",
		collectionId: d.collectionId,
		title: d.title,
		kind: KINDS[d.kind] ?? "note",
		lang: d.lang,
		translationGroupId: d.translationGroupId,
		isPublic: d.isPublic,
		indexable: d.indexable,
		hiddenFromAi: d.hiddenFromAi,
		authorName: d.authorName,
		sortOrder: d.sortOrder,
		version: d.version,
		tags: [...d.tags],
		createdAt: num(d.createdAt),
		updatedAt: num(d.updatedAt),
		deletedAt: num(d.deletedAt),
		purgeAt: num(d.purgeAt),
		file: d.file === undefined ? null : toFile(d.file),
		origin: d.origin === "" ? "human" : d.origin,
		aiModel: d.aiModel,
		confidence: d.confidence,
		classification: classificationOf(d.classification),
		classificationBy: d.classificationBy,
	};
}

function toCollection(c: WireCollection): KbCollection {
	return {
		id: c.id,
		parentId: c.parentId,
		name: c.name,
		sortOrder: c.sortOrder,
		hiddenFromAi: c.hiddenFromAi,
		purpose: c.purpose,
		createdAt: num(c.createdAt),
		updatedAt: num(c.updatedAt),
	};
}

function toVersionInfo(v: WireVersionInfo): KbVersionInfo {
	return {
		version: v.version,
		title: v.title,
		authorId: num(v.authorId),
		via: v.via,
		aiMade: v.aiMade,
		summary: v.summary,
		restoredFrom: v.restoredFrom,
		createdAt: num(v.createdAt),
	};
}

function required<T>(value: T | undefined): T {
	if (value === undefined) throw new KbError("other", "the server answered without the expected field");
	return value;
}

/** Refusals are told by the word before the colon of their message (kb.proto). */
const WORDS: Readonly<Record<string, KbErrorKind>> = {
	kb_disabled: "disabled",
	kb_closed: "closed",
	kb_not_found: "not_found",
	kb_forbidden: "forbidden",
	kb_conflict: "conflict",
	kb_invalid: "invalid",
	kb_op_reused: "op_reused",
	kb_unsupported_type: "unsupported_type",
	kb_wrong_content: "wrong_content",
	kb_encrypted: "encrypted",
	kb_unsafe_archive: "unsafe_archive",
	kb_too_large: "too_large",
	kb_storage_full: "storage_full",
	kb_files_off: "files_off",
	kb_no_file: "no_file",
	kb_duplicate: "duplicate",
	kb_undo_expired: "undo_expired",
	kb_undo_used: "undo_used",
	kb_undo_stale: "undo_stale",
	kb_pdf_blocked: "pdf_blocked",
	kb_confidential: "confidential",
	kb_kit_changed: "kit_changed",
	kb_kit_not_pending: "kit_not_pending",
};

function wordKind(message: string): KbErrorKind | null {
	const word = /^(kb_[a-z_]+)/.exec(message.trim())?.[1];
	return word === undefined ? null : (WORDS[word] ?? null);
}

/**
 * The server was not reached or did not answer: a gateway error, a call past
 * its deadline, or a fetch that failed (Connect wraps fetch's TypeError as
 * Unknown, which a plain server error also is, so the cause tells them apart).
 */
function unreachable(e: ConnectError): boolean {
	return e.code === Code.Unavailable || e.code === Code.DeadlineExceeded || (e.code === Code.Unknown && e.cause instanceof TypeError);
}

/** The KbError of a failed call. */
export function kbError(err: unknown): KbError {
	if (err instanceof KbError) return err;
	const e = ConnectError.from(err);
	const word = wordKind(e.rawMessage);
	if (word !== null) return new KbError(word, e.rawMessage);
	if (e.code === Code.Canceled) return new KbError("canceled");
	if (unreachable(e)) return new KbError("network");
	return new KbError("other", e.rawMessage);
}

async function call<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (err) {
		throw kbError(err);
	}
}

function savedOf(r: { document?: WireDocument | undefined; duplicates: readonly WireFile[] }): KbSaved {
	return { document: r.document === undefined ? null : toDocument(r.document), duplicates: r.duplicates.map(toFile) };
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/** PUTs the bytes to the short-lived upload URL, reporting progress; the answer is UploadKbFileResponse as JSON. */
function put(url: string, request: Pick<UploadRequest, "file" | "onProgress" | "signal">): Promise<KbSaved> {
	return new Promise((resolve, reject) => {
		const xhr = new XMLHttpRequest();
		xhr.open("PUT", url);
		xhr.responseType = "text";
		xhr.upload.onprogress = (event) => {
			if (event.lengthComputable && event.total > 0) request.onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
		};
		xhr.onerror = () => reject(new KbError("network"));
		xhr.onabort = () => reject(new KbError("canceled"));
		xhr.onload = () => {
			const body = parseJson(xhr.responseText);
			// 200, and 409 with the duplicates, both carry UploadKbFileResponse.
			if ((xhr.status === 200 || xhr.status === 409) && body !== null && typeof body === "object" && !("code" in body)) {
				try {
					resolve(savedOf(fromJson(UploadKbFileResponseSchema, body as JsonValue, { ignoreUnknownFields: true })));
				} catch {
					reject(new KbError("other", "the upload answered something unreadable"));
				}
				return;
			}
			const code = body !== null && typeof body === "object" && "code" in body && typeof body.code === "string" ? body.code : "";
			// The message keeps what follows the word (a conflict's current_version=<n>).
			const message = body !== null && typeof body === "object" && "message" in body && typeof body.message === "string" ? `${code}: ${body.message}` : code;
			reject(new KbError(wordKind(code) ?? (xhr.status >= 500 ? "network" : "other"), message));
		};
		const abort = () => xhr.abort();
		if (request.signal.aborted) {
			reject(new KbError("canceled"));
			return;
		}
		request.signal.addEventListener("abort", abort, { once: true });
		xhr.onloadend = () => request.signal.removeEventListener("abort", abort);
		xhr.send(request.file);
	});
}

function createKbClient(transport: Transport): KbApi {
	const rpc = createClient(KbService, transport);
	const users = createClient(UsersService, transport);
	return {
		status: () => call(async () => toStatus(await rpc.getKbStatus({}))),
		documents: () => call(async () => (await rpc.listKbDocuments({})).documents.map(toDocument)),
		collections: () => call(async () => (await rpc.listKbCollections({})).collections.map(toCollection)),
		pins: () => call(async () => (await rpc.listKbPins({})).documents.map(toDocument)),
		trash: () => call(async () => (await rpc.listKbTrash({})).documents.map(toDocument)),
		document: (id) =>
			call(async () => {
				const r = await rpc.getKbDocument({ id });
				return {
					document: toDocument(required(r.document)),
					markdown: r.markdown,
					outgoing: r.outgoing.map((l) => ({ documentId: l.documentId, title: l.title, written: l.written })),
					backlinks: r.backlinks.map((l) => ({ documentId: l.documentId, title: l.title, written: "" })),
					sources: r.sources.map((s) => ({ chatId: num(s.chatId), seq: num(s.seq), savedAt: num(s.savedAt) })),
					imageUrls: { ...r.imageUrls },
				};
			}),
		search: (query, scope, offset) =>
			call(async () => {
				const r = await rpc.searchKb({ query, scope: SEARCH_SCOPES[scope], limit: 20, offset });
				return { hits: toHits(r.hits), nextOffset: r.nextOffset, suggestion: r.suggestion, near: toHits(r.near) };
			}),
		searchByMeaning: (query, scope) =>
			call(async () => {
				const r = await rpc.searchKbByMeaning({ query, scope: SEARCH_SCOPES[scope] });
				const state = MEANING_STATES[r.state] ?? "failed";
				return { state, hits: state === "ok" ? toHits(r.hits) : [] };
			}),
		setPinned: (id, pinned, opId) =>
			call(async () => {
				await rpc.setKbPinned({ id, pinned, opId });
			}),
		setTags: (id, tags, opId) => call(async () => toDocument(required((await rpc.setKbDocumentTags({ id, tags: [...tags], opId })).document))),
		suggestTags: (id) => call(async () => (await rpc.suggestKbTags({ id })).tags),
		trashDocument: (id, opId) => call(async () => toDocument(required((await rpc.trashKbDocument({ id, opId })).document))),
		setClassification: (id, classification, opId) =>
			call(async () => toDocument(required((await rpc.setKbDocumentClassification({ id, classification, opId })).document))),
		topicArt: () => call(async () => (await rpc.listKbTopicArt({})).topicArt.map((a) => ({ branch: a.branch, crystal: a.crystal }))),
		restoreDocument: (id, opId) => call(async () => toDocument(required((await rpc.restoreKbDocument({ id, opId })).document))),
		purgeDocument: (id, opId) =>
			call(async () => {
				await rpc.purgeKbDocument({ id, opId });
			}),
		share: (id) => call(async () => toShare((await rpc.getKbShare({ id })).share)),
		setPublication: (id, isPublic, indexable, opId) =>
			call(async () => toShare((await rpc.setKbPublication({ id, public: isPublic, indexable, opId })).share)),
		createShareLink: (id, expiry) =>
			call(async () => {
				const r = await rpc.createKbShareLink({ id, expiry: SHARE_EXPIRIES[expiry] });
				return { token: r.token, share: toShare(r.share) };
			}),
		revokeShareLink: (id, opId) => call(async () => toShare((await rpc.revokeKbShareLink({ id, opId })).share)),
		setDocumentHidden: (id, hidden, opId) => call(async () => toDocument(required((await rpc.setKbDocumentHiddenFromAI({ id, hidden, opId })).document))),
		setCollectionHidden: (id, hidden, opId) =>
			call(async () => toCollection(required((await rpc.setKbCollectionHiddenFromAI({ id, hidden, opId })).collection))),
		saveFromMessage: (request) =>
			call(async () =>
				savedOf(
					await rpc.saveKbFromMessage({
						chatId: BigInt(request.chatId),
						seq: BigInt(request.seq),
						file: request.file,
						title: request.title,
						keepDuplicate: request.keepDuplicate,
						opId: request.opId,
					}),
				),
			),
		upload: async (request) => {
			const target = await call(() =>
				rpc.createKbUpload({
					name: request.file.name,
					size: BigInt(request.file.size),
					hiddenFromAi: request.hiddenFromAi,
					keepDuplicate: request.keepDuplicate,
					opId: request.opId,
				}),
			);
			return put(target.url, request);
		},
		fileUrl: (fileId, inline = false) => call(async () => (await rpc.getKbFileUrl({ fileId, inline })).url),
		fileText: (fileId) =>
			call(async () => {
				const r = await rpc.getKbFileText({ fileId });
				return { text: r.text, state: toFileText(r.state) };
			}),
		uploadVersion: async (request) => {
			const target = await call(() =>
				rpc.createKbUpload({
					name: request.file.name,
					size: BigInt(request.file.size),
					documentId: request.documentId,
					baseVersion: request.baseVersion,
					opId: request.opId,
				}),
			);
			return put(target.url, { file: request.file, onProgress: () => undefined, signal: new AbortController().signal });
		},
		versions: (id) => call(async () => (await rpc.listKbVersions({ id })).versions.map(toVersionInfo)),
		version: (id, version) =>
			call(async () => {
				const r = await rpc.getKbVersion({ id, version });
				return { info: toVersionInfo(required(r.version)), markdown: r.markdown };
			}),
		createDocument: (request) =>
			call(async () =>
				toDocument(
					required(
						(
							await rpc.createKbDocument({
								title: request.title,
								markdown: request.markdown,
								kind: KbDocumentKind.NOTE,
								lang: request.lang,
								opId: request.opId,
							})
						).document,
					),
				),
			),
		editDocument: (request) =>
			call(async () =>
				toDocument(
					required(
						(
							await rpc.editKbDocument({
								id: request.id,
								baseVersion: request.baseVersion,
								title: request.title,
								markdown: request.markdown,
								opId: request.opId,
							})
						).document,
					),
				),
			),
		restoreVersion: (id, version, baseVersion, opId) =>
			call(async () => toDocument(required((await rpc.restoreKbVersion({ id, version, baseVersion, opId })).document))),
		memory: () =>
			call(async () => {
				const r = await rpc.getKbMemory({});
				return {
					paused: r.paused,
					sensitive: r.sensitive,
					topics: r.topics.flatMap((t) =>
						t.document === undefined
							? []
							: [{ document: toDocument(t.document), summary: t.summary, chatId: num(t.chatId), sensitive: t.sensitive, items: t.items, repo: t.repo, machine: t.machine }],
					),
				};
			}),
		setMemorySettings: (change, opId) =>
			call(async () => {
				const r = await rpc.setKbMemorySettings({ paused: change.paused, sensitive: change.sensitive, opId });
				return { paused: r.paused, sensitive: r.sensitive };
			}),
		undoMemory: (token, opId) =>
			call(async () => {
				const r = await rpc.undoKbMemory({ token, opId });
				return { documentId: r.documentId, trashed: r.trashed };
			}),
		forgetMemory: (opId) => call(async () => (await rpc.forgetKbMemory({ opId })).trashed),
		memorySyncMachines: () =>
			call(async () =>
				(await rpc.listKbMemorySyncMachines({})).machines.map((m) => ({
					machine: m.machine,
					tools: m.tools,
					harvestedAt: num(m.harvestedAt),
					harvested: m.harvested,
					renderedAt: num(m.renderedAt),
					rendered: m.rendered,
					consolidatedAt: num(m.consolidatedAt),
					changes: m.changes,
					error: m.error,
					seenAt: num(m.seenAt),
					lease: m.lease,
				})),
			),
		aiKit: () =>
			call(async () =>
				(await rpc.listKbAIKit({})).plugins.map((p) => ({
					name: p.name,
					scope: p.scope,
					repo: p.repo,
					description: p.description,
					latestVersion: p.latestVersion,
					latestStatus: p.latestStatus,
					pending: p.pending,
					deleted: p.deleted,
					updatedAt: num(p.updatedAt),
				})),
			),
		aiKitHistory: (name) => call(async () => (await rpc.getKbAIKitHistory({ name })).versions.map(toAiKitVersion)),
		decideAiKit: (id, approve, reason, opId) =>
			call(async () => toAiKitVersion(required((await rpc.decideKbAIKit({ id: BigInt(id), approve, reason, opId })).version))),
		aiKitFiles: (id) =>
			call(async () => {
				const r = await rpc.getKbAIKitFiles({ id: BigInt(id) });
				return {
					version: toAiKitVersion(required(r.version)),
					files: r.files.map((f) => ({ path: f.path, executable: f.executable, size: f.size, binary: f.binary, text: f.text })),
				};
			}),
		rollbackAiKit: (name, toVersion, opId) => call(async () => toAiKitVersion(required((await rpc.rollbackKbAIKit({ name, toVersion, opId })).version))),
		aiKitMachines: () =>
			call(async () =>
				(await rpc.listKbAIKitMachines({})).machines.map((m) => ({
					machine: m.machine,
					report: jsonObject(m.reportJson),
					reportedAt: num(m.reportedAt),
					publisher: m.publisher,
				})),
			),
		sessionUserId: () =>
			call(async () => {
				const r = await users.getSelf({ allowSignedOut: true });
				return r.user === undefined ? 0 : num(r.user.id);
			}),
	};
}

const clients = new WeakMap<Transport, KbApi>();

/** The knowledge base calls on `transport`, one client per transport. */
export function kbClient(transport: Transport): KbApi {
	let client = clients.get(transport);
	if (client === undefined) {
		client = createKbClient(transport);
		clients.set(transport, client);
	}
	return client;
}
