/**
 * How the machine's Knowledge Base writers talk to Chat's tools (the kb group,
 * called without its `kb_` prefix): reading an answer's JSON, the documents
 * kb_capture_list and kb_search give, and telling a Chat that does not know a
 * tool or an argument yet (an older server) from a real refusal, so a newer
 * tunelo falls back to what that server knows.
 */

export interface KbCallResult {
	isError?: boolean | undefined;
	content?: readonly { type: string; text?: string }[];
}

/** Calls a Knowledge Base tool on Chat with the machine's sign-in. */
export type KbCall = (tool: string, args: Record<string, unknown>) => Promise<KbCallResult>;

export const textOf = (r: KbCallResult): string => (r.content ?? []).map((c) => c.text ?? "").join(" ");

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The JSON object an answer holds; undefined for an error or anything else. */
export function jsonOf(r: KbCallResult): Record<string, unknown> | undefined {
	if (r.isError) return undefined;
	for (const c of r.content ?? []) {
		if (c.type !== "text" || c.text === undefined) continue;
		try {
			const v: unknown = JSON.parse(c.text);
			if (isRecord(v)) return v;
		} catch {
			// Not JSON: the next part may be.
		}
	}
	return undefined;
}

/**
 * Chat answered that it does not know the tool (the MCP SDK's "unknown tool") or refused an argument it has no field
 * for (schema validation): a server older than this tunelo, not a refusal of the document.
 */
const OLD_SERVER = /unknown tool|no such tool|tool not found|additional propert|validating "?arguments|invalid params|is not an internal tool/i;

export function isOldServer(r: KbCallResult): boolean {
	return r.isError === true && OLD_SERVER.test(textOf(r));
}

/** Chat takes no capture for now (the day's cap, «AI ghi» hidden from AI, Knowledge closed): the writer waits. */
export function isPaused(r: KbCallResult): boolean {
	return r.isError === true && /kb_capture_cap|kb_capture_off|kb_closed|kb_read_only/.test(textOf(r));
}

/** Calls `tool` with `args`; when Chat is older and refuses the new arguments, once more with `plain` only. */
export async function callOrPlain(call: KbCall, tool: string, args: Record<string, unknown>, plain: Record<string, unknown>): Promise<KbCallResult> {
	const r = await call(tool, args);
	return isOldServer(r) ? call(tool, plain) : r;
}

/** A document as kb_capture_list and kb_search list it (what the writers use of it). */
export interface KbDocRow {
	id: string;
	title: string;
	tags: string[];
	excerpt: string;
	/** "" when Chat gives none (older servers, search results). */
	classification: string;
	classificationBy: string;
	/** The verdict of the Advisor's last weighing, when Chat gives it; "" otherwise. */
	classificationVerdict: string;
	origin: string;
	updatedAt: string;
	/** Others can read it (public or a live link): Chat refuses AI changes to it (kb_shared). False when Chat does not say. */
	shared: boolean;
}

const str = (v: unknown, max = 500): string => (typeof v === "string" ? v.slice(0, max) : "");

export function docRow(raw: unknown): KbDocRow | undefined {
	if (!isRecord(raw)) return undefined;
	const id = str(raw.id, 100);
	if (id === "") return undefined;
	const meta = isRecord(raw.classification_meta) ? raw.classification_meta : {};
	return {
		id,
		title: str(raw.title, 300),
		tags: Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === "string").map((t) => t.slice(0, 200)) : [],
		excerpt: str(raw.excerpt, 600),
		classification: str(raw.classification, 20),
		classificationBy: str(raw.classification_by, 20),
		classificationVerdict: str(meta.verdict, 20),
		origin: str(raw.origin, 30),
		updatedAt: str(raw.updated_at, 40),
		shared: raw.shared === true,
	};
}

export function docRows(list: unknown): KbDocRow[] {
	return Array.isArray(list) ? list.flatMap((d) => docRow(d) ?? []) : [];
}

/** The Markdown of a document (kb_get_document); undefined when it cannot be read. */
export async function documentText(call: KbCall, id: string): Promise<string | undefined> {
	const doc = jsonOf(await call("get_document", { id }));
	return doc !== undefined && typeof doc.markdown === "string" ? doc.markdown : undefined;
}
