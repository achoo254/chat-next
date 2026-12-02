// Reading a Knowledge Base tool's answer as it came in the tool row: the
// answer object bare, or inside an MCP result (structuredContent, or a text
// content holding it), and the links in it that are the Knowledge Base's own.
// Shared by the source chips (kb-sources.tsx) and the memory chip
// (kb-memory-chip.tsx).
//
// The Knowledge Base lives in this app: its links are https links of this
// app's own origin under /kb, opened in the app. Older sessions hold links of
// the previous Knowledge Base (kb.<domain>), frozen and moved here with the
// same document ids: a document's link opens it here, its memory page opens
// the memory here (its undo links expired long ago), and any other page of it
// opens where it is. Any other link is not shown.
import { brand } from "../../brand.ts";
import { kbPaths } from "../../kb/kb-paths.ts";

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

/** The origins a Knowledge Base link may have: this app's own, and the previous Knowledge Base's. */
export interface KbOrigins {
	readonly chat: string;
	readonly legacy: string;
}

export const KB_ORIGINS: KbOrigins = { chat: brand.kbOrigin, legacy: brand.legacyKbOrigin };

/** Where a Knowledge Base link opens. */
export interface KbTarget {
	/** An in-app path (this app's /kb pages) when `inApp`; else the previous Knowledge Base's https link. */
	readonly href: string;
	readonly inApp: boolean;
	/** The document it opens; "" for another page. */
	readonly documentId: string;
}

/** Document ids, kept from the previous Knowledge Base. */
const DOC_ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CHAT_DOC_PATH = new RegExp(`^/kb/d/(${DOC_ID})$`, "i");
const LEGACY_DOC_PATH = new RegExp(`^/d/(${DOC_ID})$`, "i");

/** Where `url` opens when it is a Knowledge Base link (https, of `origins`); null for any other value. */
export function kbTarget(url: unknown, origins: KbOrigins = KB_ORIGINS): KbTarget | null {
	if (typeof url !== "string") return null;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	if (parsed.protocol !== "https:") return null;
	const path = parsed.pathname;
	if (parsed.origin === origins.chat) {
		if (path !== "/kb" && !path.startsWith("/kb/")) return null;
		return { href: `${path}${parsed.search}${parsed.hash}`, inApp: true, documentId: CHAT_DOC_PATH.exec(path)?.[1]?.toLowerCase() ?? "" };
	}
	if (parsed.origin !== origins.legacy) return null;
	const legacyDoc = LEGACY_DOC_PATH.exec(path)?.[1]?.toLowerCase();
	if (legacyDoc !== undefined) return { href: `${kbPaths.doc(legacyDoc)}${parsed.hash}`, inApp: true, documentId: legacyDoc };
	if (path === "/memory") return { href: kbPaths.memory(), inApp: true, documentId: "" };
	return { href: parsed.href, inApp: false, documentId: "" };
}
