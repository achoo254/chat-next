// A question from the Chat app's AI panel carries, before what the user typed,
// the chat's context (its first question) and the messages asked about. Each
// goes inside its own tag, which the AI reads as plain structure and the
// panel's transcript folds away, so the bubble shows only the question.

const CONTEXT_TAG = "chat_context";
const QUOTE_TAG = "quoted_messages";
const KB_TAG = "kb_documents";

function wrap(tag: string, text: string): string {
	return `<${tag}>\n${text}\n</${tag}>`;
}

/** The chat's context, as the first question of the chat's session holds it. */
export function wrapChatContext(text: string): string {
	return wrap(CONTEXT_TAG, text);
}

/** The messages a question is about. */
export function wrapQuotedMessages(text: string): string {
	return wrap(QUOTE_TAG, text);
}

/** A Knowledge document a question is about. Only its id and version go to the AI: it reads the text through its own tool. */
export interface AskedDoc {
	readonly id: string;
	/** The version the user saw when choosing it. */
	readonly version: number;
	/** Shown in the panel only; never sent. */
	readonly title: string;
}

/**
 * The Knowledge documents a question is about: their ids and versions, not
 * their text. The AI reads each with kb_get_document, which the server
 * answers only for what the user's AI may read (a document hidden from AI,
 * trashed or someone else's is refused there, whatever this list says).
 */
export function wrapKbDocuments(docs: readonly AskedDoc[]): string {
	const lines = docs.map((d) => `- id: ${d.id}, version: ${d.version}`);
	return wrap(
		KB_TAG,
		[
			"The question is about these Knowledge documents. Read each one with the tool kb_get_document (by id) before answering, name the ones you used, and say when one cannot be read or has changed since the version listed.",
			...lines,
		].join("\n"),
	);
}

export interface AskedParts {
	/** The chat's context; "" when the message has none. */
	readonly context: string;
	/** The Knowledge documents asked about, as wrapKbDocuments wrote them; left out when none. */
	readonly docs?: string;
	/** The messages asked about; "" when none. */
	readonly quote: string;
	/** What the user typed; "" for a question that is only a quote. */
	readonly question: string;
}

function take(tag: string, text: string): { readonly inner: string; readonly rest: string } | null {
	const open = `<${tag}>\n`;
	const close = `\n</${tag}>`;
	if (!text.startsWith(open)) return null;
	const end = text.indexOf(close, open.length);
	if (end < 0) return null;
	return { inner: text.slice(open.length, end), rest: text.slice(end + close.length).replace(/^\n+/, "") };
}

/** The parts of a message the panel sent; null for a message with none of the tags (typed elsewhere, or before the tags). */
export function splitAsked(text: string): AskedParts | null {
	const context = take(CONTEXT_TAG, text);
	const afterContext = context?.rest ?? text;
	const docs = take(KB_TAG, afterContext);
	const afterDocs = docs?.rest ?? afterContext;
	const quote = take(QUOTE_TAG, afterDocs);
	if (context === null && docs === null && quote === null) return null;
	return {
		context: context?.inner ?? "",
		...(docs === null ? {} : { docs: docs.inner }),
		quote: quote?.inner ?? "",
		question: (quote?.rest ?? afterDocs).trim(),
	};
}
