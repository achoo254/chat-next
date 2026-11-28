// Reading a Knowledge Base tool's answer as it came in the tool row: the
// answer object bare, or inside an MCP result (structuredContent, or a text
// content holding it), and the links in it that are the Knowledge Base's own.
// Shared by the source chips (kb-sources.tsx) and the memory chip
// (kb-memory-chip.tsx).

/** True when `name` is one of `tools`, bare or under a client prefix ("mcp__tunelo__kb_search"). */
export function isKbTool(name: string, tools: readonly string[]): boolean {
	return tools.some((tool) => name === tool || name.endsWith(`__${tool}`));
}

/** A plain object, or null for anything else (arrays included). */
export function record(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function parse(text: string): Record<string, unknown> | null {
	try {
		return record(JSON.parse(text));
	} catch {
		return null;
	}
}

/** The answer objects of a tool's output: the top one, its structuredContent and each text content holding JSON. */
export function answersOf(output: string): Record<string, unknown>[] {
	const top = parse(output);
	if (top === null) return [];
	const found = [top];
	const structured = record(top.structuredContent);
	if (structured !== null) found.push(structured);
	if (Array.isArray(top.content)) {
		for (const part of top.content) {
			const item = record(part);
			const inner = item !== null && typeof item.text === "string" ? parse(item.text) : null;
			if (inner !== null) found.push(inner);
		}
	}
	return found;
}

/** A link of the Knowledge Base itself (https, its origin); null for any other value. */
export function kbLink(url: unknown, origin: string): string | null {
	if (typeof url !== "string") return null;
	try {
		const parsed = new URL(url);
		return parsed.protocol === "https:" && parsed.origin === origin ? parsed.href : null;
	} catch {
		return null;
	}
}
