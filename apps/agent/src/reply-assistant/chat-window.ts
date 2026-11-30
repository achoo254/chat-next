// The part of a chat one reply analysis reads before its AI turn, with the
// machine's own sign-in to Chat (as the chat inbox reads): who the owner is,
// the chat's title, and its newest messages up to the run's through_seq.
// Reading them here spares the turn its first tool calls.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { type InboxMessage, answerOf, historyOf, isHiddenError, selfIdOf, selfNamesOf } from "../chat-inbox/inbox-messages.ts";

/** Messages read before the turn; older ones the turn reads itself if it needs them. */
export const WINDOW_MESSAGES = 60;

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

export async function readChatWindow(call: ChatCall, chatId: number, throughSeq: number): Promise<ChatWindow> {
	const self = await readSelf(call);
	const chat = answerOf(await call("get_chat", { chat_id: chatId }));
	if (!chat.ok) throw failed("reading the chat", chat.error);
	const info = typeof chat.value === "object" && chat.value !== null ? (chat.value as { chat?: { title?: unknown } }).chat : undefined;
	const title = typeof info?.title === "string" ? info.title : "";
	const page = answerOf(await call("get_messages", { chat_id: chatId, offset_seq: throughSeq + 1, direction: "older", limit: WINDOW_MESSAGES }));
	if (!page.ok) throw failed("reading the messages", page.error);
	const messages = historyOf(page.value).messages.filter((m) => m.seq <= throughSeq);
	return { self, title, messages };
}
