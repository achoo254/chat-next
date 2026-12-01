// The part of a chat one reply analysis reads before its AI turn, with the
// machine's own sign-in to Chat (as the chat inbox reads): who the owner is,
// the chat's title, and the messages the server chose for the run. It chose
// the people the run may name from exactly those, so all of them are read,
// page by page, and no others; a run that cannot read them all fails, since
// its result would count them as read. An older server chooses none: the
// newest up to the run's through_seq are read. Reading them here spares the
// turn its first tool calls.
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { BeginAnalysis, MessageSpan } from "./reply-machine-api.ts";
import { type InboxMessage, answerOf, historyOf, isHiddenError, selfIdOf, selfNamesOf } from "../chat-inbox/inbox-messages.ts";

/** Messages read for an older server; older ones the turn reads itself if it needs them. */
export const WINDOW_MESSAGES = 60;
/** The most messages Chat gives in one page. */
export const PAGE_MESSAGES = 200;

export type ChatCall = (tool: "get_me" | "get_chat" | "get_messages", args: Record<string, unknown>) => Promise<CallToolResult>;

export interface ChatWindow {
	self: { id: number; name: string };
	title: string;
	messages: InboxMessage[];
}

/** Chat refused the chat itself (hidden from AI since the run began). */
export class ChatRefused extends Error {}

function failed(what: string, error: string): Error {
	return isHiddenError(error) ? new ChatRefused("the chat is hidden from AI") : new Error(`${what} failed`);
}

/** The owner on Chat (get_me). */
export async function readSelf(call: ChatCall): Promise<{ id: number; name: string }> {
	const me = answerOf(await call("get_me", {}));
	const id = me.ok ? selfIdOf(me.value) : undefined;
	if (!me.ok || id === undefined) throw new Error("Chat did not say who is signed in on this machine");
	const names = selfNamesOf(me.value);
	return { id, name: names.name || names.username };
}

/** Messages below `offsetSeq`, oldest first. */
async function readPage(call: ChatCall, chatId: number, offsetSeq: number, limit: number): Promise<InboxMessage[]> {
	const page = answerOf(await call("get_messages", { chat_id: chatId, offset_seq: offsetSeq, direction: "older", limit }));
	if (!page.ok) throw failed("reading the messages", page.error);
	return historyOf(page.value).messages;
}

/** Every message of `span` and no other, oldest first. */
async function readSpan(call: ChatCall, chatId: number, span: MessageSpan): Promise<InboxMessage[]> {
	const found = new Map<number, InboxMessage>();
	let oldest = span.toSeq + 1;
	while (oldest > span.fromSeq) {
		const left = span.messages - found.size;
		const page = await readPage(call, chatId, oldest, left > 0 ? Math.min(left, PAGE_MESSAGES) : PAGE_MESSAGES);
		const first = page[0];
		if (first === undefined) break;
		if (first.seq >= oldest) throw new Error("reading the messages failed");
		for (const m of page) if (m.seq >= span.fromSeq && m.seq <= span.toSeq) found.set(m.seq, m);
		oldest = first.seq;
	}
	if (found.size < span.messages) throw new Error("reading the messages failed");
	return [...found.values()].sort((a, b) => a.seq - b.seq);
}

export async function readChatWindow(call: ChatCall, chatId: number, { spans, throughSeq }: Pick<BeginAnalysis, "spans" | "throughSeq">): Promise<ChatWindow> {
	const self = await readSelf(call);
	const chat = answerOf(await call("get_chat", { chat_id: chatId }));
	if (!chat.ok) throw failed("reading the chat", chat.error);
	const info = typeof chat.value === "object" && chat.value !== null ? (chat.value as { chat?: { title?: unknown } }).chat : undefined;
	const title = typeof info?.title === "string" ? info.title : "";
	const messages: InboxMessage[] = [];
	if (spans.length === 0) messages.push(...(await readPage(call, chatId, throughSeq + 1, WINDOW_MESSAGES)).filter((m) => m.seq <= throughSeq));
	for (const span of spans) messages.push(...(await readSpan(call, chatId, span)));
	return { self, title, messages };
}
