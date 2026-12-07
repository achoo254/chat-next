// The intelligence sources of the account (ADR 0041) as the group info panel
// needs them: which chats the «Tình báo» bot reads, and turning one chat on.
// The bot's /nguon manages the rest (the reader machine, turning sources
// off). Failures are KbErrors, as for the rest of Knowledge.
import { createClient, type Transport } from "@connectrpc/connect";
import { KbService, type KbIntelSourceList } from "@achoo254/chat-proto/kb";
import { newOpId } from "../../kb/kb-api.ts";
import { kbError } from "../../kb/kb-client.ts";

/** What turning a chat on as a source sends: the chat, its title and its app ("" for a channel of Chat itself). */
export interface IntelSourceInput {
	readonly chatId: number;
	readonly title: string;
	readonly app: string;
}

export interface IntelSourceApi {
	/** The chats that are sources now. */
	sourceIds(): Promise<ReadonlySet<number>>;
	/** Turns a chat on as a source; the chats that are sources after the change. */
	add(input: IntelSourceInput): Promise<ReadonlySet<number>>;
}

/** int64 ids below 2^53 by the API's ID convention (ADR 0001); anything else is no chat. */
function idsOf(list: KbIntelSourceList | undefined): ReadonlySet<number> {
	const ids = new Set<number>();
	for (const source of list?.sources ?? []) {
		const id = Number(source.chatId);
		if (Number.isSafeInteger(id) && id > 0) ids.add(id);
	}
	return ids;
}

async function call<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (err) {
		throw kbError(err);
	}
}

const clients = new WeakMap<Transport, IntelSourceApi>();

/** The intelligence sources calls on `transport`, one client per transport. */
export function intelSourceClient(transport: Transport): IntelSourceApi {
	let client = clients.get(transport);
	if (client === undefined) {
		const rpc = createClient(KbService, transport);
		client = {
			sourceIds: () => call(async () => idsOf((await rpc.listKbIntelSources({})).list)),
			add: (input) =>
				call(async () => idsOf((await rpc.setKbIntelSource({ chatId: BigInt(input.chatId), title: input.title, app: input.app, on: true, opId: newOpId() })).list)),
		};
		clients.set(transport, client);
	}
	return client;
}
