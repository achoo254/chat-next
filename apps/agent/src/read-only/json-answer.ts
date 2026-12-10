// The JSON answer of a read-only AI turn: the object found in its text,
// checked against a schema with every secret hidden, and the prompt that asks
// again when it does not fit.
import type { z } from "zod";
import { redact } from "../mcp/redact.ts";

function flat(text: string): string {
	return text.replace(/(?:[^\S\ufeff]|\u0085)+/g, " ").trim();
}

function clip(text: string, max: number): string {
	const line = flat(text);
	return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** The first prompt again, with why its answer did not fit. */
export function retryPrompt(first: string, error: string): string {
	return `${first}\n\nLần trả lời trước không đúng mẫu JSON (${clip(error, 500)}). Trả lời lại đúng một đối tượng JSON theo mẫu trên.`;
}

/** The JSON object an answer holds, from its first "{" to its last "}". */
export function jsonObjectOf(text: string): unknown {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) throw new Error("the answer holds no JSON object");
	return JSON.parse(text.slice(start, end + 1)) as unknown;
}

/** `value` with every secret in its strings hidden. On the parsed value: hiding in the JSON text could break it, or miss an escaped secret. */
function redactStrings(value: unknown): unknown {
	if (typeof value === "string") return redact(value);
	if (Array.isArray(value)) return value.map(redactStrings);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, redactStrings(child)]));
}

/**
 * `text` checked against `schema`, with every secret hidden: the value, or a
 * short reason the AI can fix (for its next try only: it may quote the
 * answer). Hiding changes lengths, so the shape is checked again after it.
 */
export function validate<T>(schema: z.ZodType<T>, text: string): { ok: true; value: T } | { ok: false; error: string } {
	let raw: unknown;
	try {
		raw = jsonObjectOf(text);
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : "not JSON" };
	}
	const first = schema.safeParse(raw);
	const parsed = first.success ? schema.safeParse(redactStrings(first.data)) : first;
	if (parsed.success) return { ok: true, value: parsed.data };
	const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
	return { ok: false, error: issues.join("; ") };
}
