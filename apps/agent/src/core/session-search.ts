/**
 * `chat_search_sessions`: the user asks "what did we say about X last time" and the AI looks it up in the other AI
 * sessions kept on this machine (their journals), without sending them anywhere. Plain word search: every word of the
 * query is looked for without case or Vietnamese marks; a message holding more of them ranks first.
 *
 * Only the user's and the AI's own text is searched. The context block the machine puts in front of a chat session's
 * first message (the chat's details and the memory index) is left out: it would match every session alike.
 *
 * A matched message is cleaned of secrets whole (`clean`) before its excerpt is cut: cut first, the excerpt could hold
 * the end of a key without the name or prefix that tells it is one. In a session the chat inbox brought other people's
 * messages into, a user message may be someone else's: its excerpt says so ("others").
 */
import { Role, type Item } from "@achoo254/chat-proto/remote/remote";

/** A session the search may look in: the caller picks which (not its own, not one with memory off). */
export type SearchableSession = {
	id: string;
	title: string;
	/** The Chat conversation the session belongs to, as a decimal string; unset for a session opened in AI Agent. */
	chatId?: string;
	updatedAt: number;
	/** The chat inbox brought other people's messages into the session: its user messages may not be the user's. */
	fromOthers?: boolean;
	items: readonly Item[];
};

/** Who said it: the user, the AI, or "others" for a user message of a session holding other people's messages. */
export type SessionSnippet = { role: "user" | "assistant" | "others"; text: string };

export type SessionHit = {
	threadId: string;
	title: string;
	chatId?: string;
	/** Unix ms of the session's last change. */
	updatedAt: number;
	snippets: SessionSnippet[];
};

export const SEARCH_LIMIT_MAX = 10;
const SNIPPETS_PER_SESSION = 3;
const SNIPPET_CHARS = 280;
const CONTEXT_OPEN = "<chat_context>\n";
const CONTEXT_CLOSE = "\n</chat_context>";

/** A message's text folded, by the stored revision it came from (a new revision is a new object). */
const foldedCache = new WeakMap<Item, string>();

/** One character without case or marks ("Ệ" → "e", "đ" → "d"), so a folded string keeps the original's indexes. */
function foldChar(c: string): string {
	const lower = c.toLowerCase();
	if (lower === "đ") return "d";
	return lower.normalize("NFD")[0] ?? lower;
}

export function fold(text: string): string {
	let out = "";
	for (const c of text) out += c.length === 1 ? foldChar(c) : c;
	return out;
}

/** The query's words, folded: short ones (a letter, a digit) are too common to mean anything. */
export function queryTerms(query: string): string[] {
	const words = fold(query)
		.split(/[^\p{L}\p{N}_.-]+/u)
		.map((w) => w.replace(/^[.-]+|[.-]+$/g, ""))
		.filter((w) => w.length >= 2);
	return [...new Set(words)];
}

/** The text of a user or AI message, without the machine's context block in front of a chat session's first one. */
function messageText(item: Item): { role: "user" | "assistant"; text: string } | undefined {
	const body = item.body;
	if (body.case !== "text") return undefined;
	const role = body.value.role === Role.USER ? "user" : body.value.role === Role.ASSISTANT ? "assistant" : undefined;
	if (role === undefined) return undefined;
	let text = body.value.text;
	if (text.startsWith(CONTEXT_OPEN)) {
		const end = text.indexOf(CONTEXT_CLOSE);
		text = end < 0 ? "" : text.slice(end + CONTEXT_CLOSE.length);
	}
	text = text.trim();
	return text === "" ? undefined : { role, text };
}

/** The message's text folded, cached by its stored revision. */
function foldedText(item: Item, text: string): string {
	let value = foldedCache.get(item);
	if (value === undefined) {
		value = fold(text);
		foldedCache.set(item, value);
	}
	return value;
}

/** Moves `i` off the second half of a surrogate pair, so a cut never splits a character. */
function onCharacter(text: string, i: number): number {
	const code = text.charCodeAt(i);
	return code >= 0xdc00 && code <= 0xdfff ? i + 1 : i;
}

/** Up to SNIPPET_CHARS of `text` around the first word found. */
function excerpt(text: string, folded: string, terms: readonly string[]): string {
	const at = Math.min(...terms.map((t) => folded.indexOf(t)).filter((i) => i >= 0));
	const start = onCharacter(text, Math.max(0, Math.min(at - Math.floor(SNIPPET_CHARS / 3), text.length - SNIPPET_CHARS)));
	const end = onCharacter(text, start + SNIPPET_CHARS);
	const cut = text.slice(start, end).replace(/\s+/g, " ").trim();
	return `${start > 0 ? "…" : ""}${cut}${end < text.length ? "…" : ""}`;
}

/**
 * The sessions whose messages hold the query's words, best first, with a few of those messages each. `clean` takes
 * the secrets out of a matched message; a word found only inside a secret does not count.
 */
export function searchSessions(sessions: readonly SearchableSession[], query: string, limit: number, clean: (text: string) => string = (text) => text): SessionHit[] {
	const terms = queryTerms(query);
	if (terms.length === 0) return [];
	const ranked: { hit: SessionHit; best: number; count: number }[] = [];
	for (const session of sessions) {
		const found: { snippet: SessionSnippet; score: number }[] = [];
		for (const item of session.items) {
			const message = messageText(item);
			if (!message) continue;
			if (!terms.some((t) => foldedText(item, message.text).includes(t))) continue;
			const text = clean(message.text);
			const folded = fold(text);
			const present = terms.filter((t) => folded.includes(t));
			if (present.length === 0) continue;
			const role = message.role === "user" && session.fromOthers === true ? "others" : message.role;
			found.push({ snippet: { role, text: excerpt(text, folded, present) }, score: present.length });
		}
		if (found.length === 0) continue;
		const best = Math.max(...found.map((f) => f.score));
		const snippets = found
			.filter((f) => f.score === best)
			.slice(-SNIPPETS_PER_SESSION)
			.map((f) => f.snippet);
		ranked.push({
			hit: { threadId: session.id, title: session.title, ...(session.chatId !== undefined ? { chatId: session.chatId } : {}), updatedAt: session.updatedAt, snippets },
			best,
			count: found.length,
		});
	}
	ranked.sort((a, b) => b.best - a.best || b.count - a.count || b.hit.updatedAt - a.hit.updatedAt);
	return ranked.slice(0, Math.max(1, Math.min(limit, SEARCH_LIMIT_MAX))).map((r) => r.hit);
}
