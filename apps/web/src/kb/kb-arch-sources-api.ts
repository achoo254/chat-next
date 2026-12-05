// «Nguồn kiến trúc» in Knowledge (ADR 0042): the sources of the
// architecture news with every decision on them, the seed keywords of the
// machine's source scout, the machine chosen to read them and the one
// reading the intelligence sources (offered as the default). The Advisor
// decides on sources by itself; the user only adds one by hand or overrides
// a decision. This is the only module that touches the generated KbService
// calls of these sources; the panel reads the types below.
import { createClient, type Transport } from "@connectrpc/connect";
import {
	KbArchDecider,
	KbArchDecision,
	KbArchReadState,
	KbArchSourceKind,
	KbArchSourceState,
	KbService,
	type KbArchSourceList as WireList,
	type KbIntelReader as WireReader,
} from "@achoo254/chat-proto/kb";
import { newOpId } from "./kb-api.ts";
import { kbError } from "./kb-client.ts";

export type KbArchSourceKindName = "telegram" | "rss" | "hnQuery" | "githubRepo" | "blueskyActor" | "redditSub";
export type KbArchSourceStateName = "candidate" | "trial" | "active" | "rejected" | "dropped";
export type KbArchReadStateName = "ok" | "hidden" | "noAi" | "error" | "waitingJoin";
export type KbArchDeciderName = "advisor" | "owner";
/** What the user may decide on a source. */
export type KbArchDecisionName = "approve" | "reject" | "drop";

export interface KbArchSource {
	readonly id: number;
	/** null: a kind this build does not know. */
	readonly kind: KbArchSourceKindName | null;
	readonly ref: string;
	readonly title: string;
	/** null: a state this build does not know. */
	readonly state: KbArchSourceStateName | null;
	/** null: not read yet (a candidate) or a state this build does not know. */
	readonly readState: KbArchReadStateName | null;
	/** A short code with readState "error". */
	readonly error: string;
	/** Read and kept since the trial began. */
	readonly seen: number;
	readonly kept: number;
	/** Unix seconds; 0 when not on trial yet. */
	readonly trialSince: number;
	/** The scout's score on a sample, 0 to 100; null without one. */
	readonly score: number | null;
	readonly sampleReason: string;
	/** null: nobody decided yet. */
	readonly decidedBy: KbArchDeciderName | null;
	/** The Advisor's confidence, 0 to 100; null without one. */
	readonly decisionP: number | null;
	readonly decisionReason: string;
	/** Unix seconds; 0 before any decision. */
	readonly decidedAt: number;
	/** How often the Advisor put it off, and when it is asked again (0: not planned). */
	readonly askCount: number;
	readonly nextAskAt: number;
	/** Unix seconds the join was asked; 0 while held back by the daily cap. */
	readonly joinRequestedAt: number;
	readonly hiddenFromAi: boolean;
	readonly readAt: number;
	readonly createdAt: number;
	readonly addedByOwner: boolean;
}

export interface KbArchReader {
	readonly machineId: number;
	readonly name: string;
	/** The machine was removed from the account since it was chosen. */
	readonly gone: boolean;
	/** Unix seconds; 0 until the machine first reported. */
	readonly seenAt: number;
}

export interface KbArchSourceList {
	/** null while no machine is chosen: nothing is read. */
	readonly reader: KbArchReader | null;
	/** The machine reading the intelligence sources, suggested as the reader; null while none is. */
	readonly intelReader: KbArchReader | null;
	readonly keywords: readonly string[];
	/** The first added first. */
	readonly sources: readonly KbArchSource[];
	readonly maxKeywords: number;
}

/** A source added by hand. */
export interface KbArchSourceInput {
	readonly kind: KbArchSourceKindName;
	readonly ref: string;
	readonly title: string;
}

/** Failures are KbErrors (kb_disabled, kb_not_found, kb_invalid…), as for the rest of Knowledge. */
export interface KbArchSourcesApi {
	list(): Promise<KbArchSourceList>;
	/** Adds a source on trial at once; the list after the change. */
	add(input: KbArchSourceInput): Promise<KbArchSourceList>;
	/** The user's decision on a source; the list after the change. */
	override(id: number, decision: KbArchDecisionName): Promise<KbArchSourceList>;
	/** Chooses the machine that reads (0: none); the list after the change. */
	setReader(machineId: number): Promise<KbArchSourceList>;
	/** Replaces the seed keywords; the list after the change. */
	setKeywords(keywords: readonly string[]): Promise<KbArchSourceList>;
}

/** The most keywords when the server does not say (ADR 0042). */
const DEFAULT_MAX_KEYWORDS = 30;

/** int64 fields below 2^53 by the API's ID convention (ADR 0001). */
function num(value: bigint): number {
	const n = Number(value);
	return Number.isSafeInteger(n) ? n : 0;
}

// The enums are read inside functions only, never when the module loads.
function kindOf(kind: KbArchSourceKind): KbArchSourceKindName | null {
	switch (kind) {
		case KbArchSourceKind.TELEGRAM:
			return "telegram";
		case KbArchSourceKind.RSS:
			return "rss";
		case KbArchSourceKind.HN_QUERY:
			return "hnQuery";
		case KbArchSourceKind.GITHUB_REPO:
			return "githubRepo";
		case KbArchSourceKind.BLUESKY_ACTOR:
			return "blueskyActor";
		case KbArchSourceKind.REDDIT_SUB:
			return "redditSub";
		default:
			return null;
	}
}

function wireKind(kind: KbArchSourceKindName): KbArchSourceKind {
	switch (kind) {
		case "telegram":
			return KbArchSourceKind.TELEGRAM;
		case "rss":
			return KbArchSourceKind.RSS;
		case "hnQuery":
			return KbArchSourceKind.HN_QUERY;
		case "githubRepo":
			return KbArchSourceKind.GITHUB_REPO;
		case "blueskyActor":
			return KbArchSourceKind.BLUESKY_ACTOR;
		case "redditSub":
			return KbArchSourceKind.REDDIT_SUB;
	}
}

function stateOf(state: KbArchSourceState): KbArchSourceStateName | null {
	switch (state) {
		case KbArchSourceState.CANDIDATE:
			return "candidate";
		case KbArchSourceState.TRIAL:
			return "trial";
		case KbArchSourceState.ACTIVE:
			return "active";
		case KbArchSourceState.REJECTED:
			return "rejected";
		case KbArchSourceState.DROPPED:
			return "dropped";
		default:
			return null;
	}
}

function readStateOf(state: KbArchReadState): KbArchReadStateName | null {
	switch (state) {
		case KbArchReadState.OK:
			return "ok";
		case KbArchReadState.HIDDEN:
			return "hidden";
		case KbArchReadState.NO_AI:
			return "noAi";
		case KbArchReadState.ERROR:
			return "error";
		case KbArchReadState.WAITING_JOIN:
			return "waitingJoin";
		default:
			return null;
	}
}

function deciderOf(decider: KbArchDecider): KbArchDeciderName | null {
	return decider === KbArchDecider.ADVISOR ? "advisor" : decider === KbArchDecider.OWNER ? "owner" : null;
}

function wireDecision(decision: KbArchDecisionName): KbArchDecision {
	switch (decision) {
		case "approve":
			return KbArchDecision.APPROVE;
		case "reject":
			return KbArchDecision.REJECT;
		case "drop":
			return KbArchDecision.DROP;
	}
}

function readerOf(r: WireReader | undefined): KbArchReader | null {
	return r === undefined ? null : { machineId: num(r.machineId), name: r.name, gone: r.gone, seenAt: num(r.seenAt) };
}

export function toArchSourceList(w: WireList | undefined): KbArchSourceList {
	return {
		reader: readerOf(w?.reader),
		intelReader: readerOf(w?.intelReader),
		keywords: w?.keywords ?? [],
		sources: (w?.sources ?? []).map((s) => ({
			id: num(s.id),
			kind: kindOf(s.kind),
			ref: s.ref,
			title: s.title,
			state: stateOf(s.state),
			readState: readStateOf(s.readState),
			error: s.error,
			seen: s.seen,
			kept: s.kept,
			trialSince: num(s.trialSince),
			score: s.hasScore ? s.score : null,
			sampleReason: s.sampleReason,
			decidedBy: deciderOf(s.decidedBy),
			decisionP: s.hasDecisionP ? s.decisionP : null,
			decisionReason: s.decisionReason,
			decidedAt: num(s.decidedAt),
			askCount: s.askCount,
			nextAskAt: num(s.nextAskAt),
			joinRequestedAt: num(s.joinRequestedAt),
			hiddenFromAi: s.hiddenFromAi,
			readAt: num(s.readAt),
			createdAt: num(s.createdAt),
			addedByOwner: s.addedByOwner,
		})),
		maxKeywords: w !== undefined && w.maxKeywords > 0 ? w.maxKeywords : DEFAULT_MAX_KEYWORDS,
	};
}

async function call<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (err) {
		throw kbError(err);
	}
}

function createClientFor(transport: Transport): KbArchSourcesApi {
	const rpc = createClient(KbService, transport);
	return {
		list: () => call(async () => toArchSourceList((await rpc.getArchSources({})).list)),
		add: (input) =>
			call(async () => toArchSourceList((await rpc.addArchSource({ kind: wireKind(input.kind), ref: input.ref, title: input.title, opId: newOpId() })).list)),
		override: (id, decision) => call(async () => toArchSourceList((await rpc.overrideArchSource({ id: BigInt(id), decision: wireDecision(decision), opId: newOpId() })).list)),
		setReader: (machineId) => call(async () => toArchSourceList((await rpc.setArchReader({ machineId: BigInt(machineId), opId: newOpId() })).list)),
		setKeywords: (keywords) => call(async () => toArchSourceList((await rpc.setArchKeywords({ keywords: [...keywords], opId: newOpId() })).list)),
	};
}

const clients = new WeakMap<Transport, KbArchSourcesApi>();

/** The architecture sources calls on `transport`, one client per transport. */
export function kbArchSourcesClient(transport: Transport): KbArchSourcesApi {
	let client = clients.get(transport);
	if (client === undefined) {
		client = createClientFor(transport);
		clients.set(transport, client);
	}
	return client;
}
