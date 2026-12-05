// «Nguồn tình báo» in Knowledge (ADR 0041): the chats the user's tunelo
// machine reads for security news, one list for the account kept by the
// server with how far each was read, and the one machine chosen to read
// them. This is the only module that touches the generated KbService calls
// of the sources; the panel reads the types below.
import { createClient, type Transport } from "@connectrpc/connect";
import { KbIntelSourceState, KbService, type KbIntelSourceList as WireList } from "@achoo254/chat-proto/kb";
import { newOpId } from "./kb-api.ts";
import { kbError } from "./kb-client.ts";

export type KbIntelSourceStateName = "ok" | "hidden" | "noAi" | "error";

export interface KbIntelSource {
	readonly chatId: number;
	readonly title: string;
	readonly app: string;
	readonly state: KbIntelSourceStateName;
	readonly error: string;
	/** The newest message read; null before the reader noted the chat's newest message. */
	readonly seenSeq: number | null;
	/** The user hides the chat from AI now (or left it): nothing is read. */
	readonly hiddenFromAi: boolean;
	/** Unix seconds; 0 before the first read. */
	readonly readAt: number;
}

export interface KbIntelReader {
	readonly machineId: number;
	readonly name: string;
	/** The machine was removed from the account since it was chosen. */
	readonly gone: boolean;
	/** Unix seconds; 0 until the machine first reported. */
	readonly seenAt: number;
}

export interface KbIntelSourceList {
	/** null while no machine is chosen: nothing is read. */
	readonly reader: KbIntelReader | null;
	readonly sources: readonly KbIntelSource[];
	readonly maxSources: number;
}

/** What turning a chat on as a source sends. */
export interface KbIntelSourceInput {
	readonly chatId: number;
	readonly title: string;
	readonly app: string;
}

/** Failures are KbErrors (kb_disabled, kb_not_found, kb_invalid…), as for the rest of Knowledge. */
export interface KbIntelSourcesApi {
	list(): Promise<KbIntelSourceList>;
	/** Turns a chat on as a source, or off; the list after the change. */
	setSource(input: KbIntelSourceInput, on: boolean): Promise<KbIntelSourceList>;
	/** Chooses the machine that reads (0: none); the list after the change. */
	setReader(machineId: number): Promise<KbIntelSourceList>;
}

/** int64 fields below 2^53 by the API's ID convention (ADR 0001). */
function num(value: bigint): number {
	const n = Number(value);
	return Number.isSafeInteger(n) ? n : 0;
}

// The enum is read inside a function only, never when the module loads.
function stateOf(state: KbIntelSourceState): KbIntelSourceStateName {
	switch (state) {
		case KbIntelSourceState.HIDDEN:
			return "hidden";
		case KbIntelSourceState.NO_AI:
			return "noAi";
		case KbIntelSourceState.ERROR:
			return "error";
		default:
			return "ok";
	}
}

export function toSourceList(w: WireList | undefined): KbIntelSourceList {
	const reader = w?.reader;
	return {
		reader: reader === undefined ? null : { machineId: num(reader.machineId), name: reader.name, gone: reader.gone, seenAt: num(reader.seenAt) },
		sources: (w?.sources ?? []).map((s) => ({
			chatId: num(s.chatId),
			title: s.title,
			app: s.app,
			state: stateOf(s.state),
			error: s.error,
			seenSeq: s.started ? num(s.seenSeq) : null,
			hiddenFromAi: s.hiddenFromAi,
			readAt: num(s.readAt),
		})),
		maxSources: w?.maxSources ?? 50,
	};
}

async function call<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (err) {
		throw kbError(err);
	}
}

function createClientFor(transport: Transport): KbIntelSourcesApi {
	const rpc = createClient(KbService, transport);
	return {
		list: () => call(async () => toSourceList((await rpc.listKbIntelSources({})).list)),
		setSource: (input, on) =>
			call(async () => toSourceList((await rpc.setKbIntelSource({ chatId: BigInt(input.chatId), title: input.title, app: input.app, on, opId: newOpId() })).list)),
		setReader: (machineId) => call(async () => toSourceList((await rpc.setKbIntelReader({ machineId: BigInt(machineId), opId: newOpId() })).list)),
	};
}

const clients = new WeakMap<Transport, KbIntelSourcesApi>();

/** The intelligence sources calls on `transport`, one client per transport. */
export function kbIntelSourcesClient(transport: Transport): KbIntelSourcesApi {
	let client = clients.get(transport);
	if (client === undefined) {
		client = createClientFor(transport);
		clients.set(transport, client);
	}
	return client;
}
