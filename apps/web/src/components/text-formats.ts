// The formatting of a text being written: entities (ADR 0004) beside the
// plain text, never markup in it. Markdown is read as Telegram's apps read it:
//
//   **bold**  __italic__  ~~strike~~  ||spoiler||  `code`  [text](url)
//   ```lang
//   code block
//   ```
//
// The message box uses it as a marker is closed and on a paste
// (plain-text-editor.ts), and the composer once more on what is sent
// (outgoingText), so a marker typed around text already there counts too.
import { isAllowedUrl, type EntityType, type MessageEntity } from "@achoo254/chat-core";
import { brand } from "../brand.ts";

/** The entities a message box can show and the user can write, outermost first. */
export const FORMAT_TYPES = ["pre", "code", "text_link", "bold", "italic", "underline", "strike", "spoiler"] as const satisfies readonly EntityType[];
export type FormatType = (typeof FORMAT_TYPES)[number];

/** Who wins where two overlap: code keeps its text as typed, a mention stays whole, styles are cut around them. */
const PRECEDENCE: readonly EntityType[] = ["pre", "code", "mention_name", "text_link", "bold", "italic", "underline", "strike", "spoiler"];

/** Most entities a message may carry (server/internal/chat entitiesMax). */
const ENTITIES_MAX = 100;
/** Longer text is not read for markdown: no message is that long, and a pasted file stays what it is. */
const MARKDOWN_MAX = 10_000;

/** The formatting part of a message's entities (its links, mentions and hashtags are found again when it is sent). */
export function formatsOf(entities: readonly MessageEntity[]): readonly MessageEntity[] {
	return entities.filter((entity) => FORMAT_TYPES.some((type) => type === entity.type));
}

/** A marked part of a text: [open, close) with its markers, [start, end) without them. */
export interface MarkdownMatch {
	readonly open: number;
	readonly start: number;
	readonly end: number;
	readonly close: number;
	readonly format: Pick<MessageEntity, "type" | "url" | "language">;
}

interface Rule {
	/** What the match ends with: the last character typed closes it. */
	readonly closing: string;
	readonly pattern: RegExp;
	readonly read: (match: RegExpExecArray) => MarkdownMatch | null;
}

/**
 * A style's doubled marker. It stands at the edge of words: not glued to a
 * letter, digit, quote, dot or slash outside (a "src/**" glob, "a__b", SQL's
 * 'a'||'b' stay as they are) nor to a space inside; on one line.
 */
function styleRule(marker: string, type: FormatType): Rule {
	// Plain inside a character class, whichever marker it is.
	const char = marker.charAt(0);
	const glued = `\\p{L}\\p{N}/\\\\'"${char}`;
	const pattern = new RegExp(`(^|[^${glued}.])[${char}]{2}([^\\s${char}](?:[^\\n]*?[^\\s${char}])?)[${char}]{2}(?![${glued}]|\\.[\\p{L}\\p{N}])`, "gu");
	return {
		closing: marker,
		pattern,
		read: (match) => {
			const open = match.index + (match[1] ?? "").length;
			const start = open + marker.length;
			const end = start + (match[2] ?? "").length;
			return { open, start, end, close: end + marker.length, format: { type } };
		},
	};
}

/** In order: what is inside code is never read as another style. */
const RULES: readonly Rule[] = [
	{
		closing: "```",
		pattern: /```(?:([A-Za-z0-9_+#.-]{0,32})\n)?([\s\S]+?)```/g,
		read: (match) => {
			const language = match[1] ?? "";
			const close = match.index + match[0].length;
			const end = close - 3;
			const start = end - (match[2] ?? "").length;
			const code = match[2] ?? "";
			if (code.trim() === "") return null;
			// The line break before the closing marker belongs to the marker.
			return { open: match.index, start, end: code.endsWith("\n") ? end - 1 : end, close, format: { type: "pre", ...(language === "" ? {} : { language }) } };
		},
	},
	{
		closing: "`",
		pattern: /(^|[^`])`([^`\n]+)`(?!`)/g,
		read: (match) => {
			const open = match.index + (match[1] ?? "").length;
			const code = match[2] ?? "";
			const end = open + 1 + code.length;
			return code.trim() === "" ? null : { open, start: open + 1, end, close: end + 1, format: { type: "code" } };
		},
	},
	{
		closing: ")",
		pattern: /\[([^[\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s()]+)\)/gi,
		read: (match) => {
			const shown = match[1] ?? "";
			const url = match[2] ?? "";
			if (shown.trim() === "" || !isAllowedUrl(url, brand.urlScheme)) return null;
			const start = match.index + 1;
			return { open: match.index, start, end: start + shown.length, close: match.index + match[0].length, format: { type: "text_link", url } };
		},
	},
	styleRule("**", "bold"),
	styleRule("__", "italic"),
	styleRule("~~", "strike"),
	styleRule("||", "spoiler"),
];

/** The marked part whose closing marker ends `text` (the text before the caret); null when there is none. */
export function closedMarkdown(text: string): MarkdownMatch | null {
	if (text.length > MARKDOWN_MAX) return null;
	for (const rule of RULES) {
		if (!text.endsWith(rule.closing)) continue;
		for (const match of text.matchAll(rule.pattern)) {
			if (match.index + match[0].length === text.length) return rule.read(match);
		}
	}
	return null;
}

export interface FormattedText {
	readonly text: string;
	readonly entities: readonly MessageEntity[];
}

/** Takes [at, at + length) out of a text and moves its entities along. */
function cut({ text, entities }: FormattedText, at: number, length: number): FormattedText {
	if (length === 0) return { text, entities };
	const moved = (position: number) => (position <= at ? position : Math.max(at, position - length));
	return {
		text: text.slice(0, at) + text.slice(at + length),
		entities: entities.flatMap((entity) => {
			const start = moved(entity.offset);
			const end = moved(entity.offset + entity.length);
			return end > start ? [{ ...entity, offset: start, length: end - start }] : [];
		}),
	};
}

/** Whether [start, end) touches code already there, whose text is kept as it is. */
function inCode(entities: readonly MessageEntity[], start: number, end: number): boolean {
	return entities.some((entity) => (entity.type === "code" || entity.type === "pre") && entity.offset < end && start < entity.offset + entity.length);
}

/** Reads the markdown of a text that may carry formatting already: its markers go, entities take their place. */
export function readMarkdown(text: string, entities: readonly MessageEntity[] = []): FormattedText {
	let out: FormattedText = { text, entities };
	if (text.length > MARKDOWN_MAX) return out;
	for (const { pattern, read } of RULES) {
		const search = new RegExp(pattern);
		for (let found = search.exec(out.text); found !== null; found = search.exec(out.text)) {
			const match = read(found);
			if (match === null || inCode(out.entities, match.open, match.start) || inCode(out.entities, match.end, match.close)) {
				// What follows this marker may still be one (counted from the marker: the character before it may be a surrogate pair).
				search.lastIndex = (match?.open ?? found.index) + 1;
				continue;
			}
			const inner = cut(cut(out, match.end, match.close - match.end), match.open, match.start - match.open);
			const length = match.end - match.start;
			out = { text: inner.text, entities: [...inner.entities, { ...match.format, offset: match.open, length }] };
			search.lastIndex = match.open + length;
		}
	}
	return out;
}

/** The parts of `entity` left once `over`, which comes first, has its place. */
function around(entity: MessageEntity, over: MessageEntity): readonly MessageEntity[] {
	const start = entity.offset;
	const end = start + entity.length;
	const from = over.offset;
	const to = from + over.length;
	if (end <= from || to <= start) return [entity];
	const part = (a: number, b: number): readonly MessageEntity[] => (b > a ? [{ ...entity, offset: a, length: b - a }] : []);
	if (over.type === "pre" || over.type === "code") return entity.type === "mention_name" ? [] : [...part(start, from), ...part(to, end)];
	// One inside the other nests; a partial overlap becomes two parts that do.
	if ((from <= start && end <= to) || (start <= from && to <= end)) return [entity];
	const at = start < from ? from : to;
	return [...part(start, at), ...part(at, end)];
}

/** The same entities, nested or apart but never partially overlapping (what the server takes), in order, at most ENTITIES_MAX. */
export function nestEntities(entities: readonly MessageEntity[]): readonly MessageEntity[] {
	const placed: MessageEntity[] = [];
	const ranked = [...entities].sort((a, b) => PRECEDENCE.indexOf(a.type) - PRECEDENCE.indexOf(b.type));
	for (const entity of ranked) {
		let parts: readonly MessageEntity[] = [entity];
		for (const over of placed) parts = parts.flatMap((part) => around(part, over));
		placed.push(...parts);
	}
	return placed.sort((a, b) => a.offset - b.offset || b.length - a.length).slice(0, ENTITIES_MAX);
}

/**
 * What the composer sends for a draft: its markdown read, white space around
 * it dropped, and its formatting together with the mentions `mentionsIn`
 * finds in the final text.
 */
export function outgoingText(text: string, formats: readonly MessageEntity[], mentionsIn: (text: string) => readonly MessageEntity[]): FormattedText {
	const read = readMarkdown(text, formats);
	const end = read.text.trimEnd().length;
	const tail = cut(read, end, read.text.length - end);
	const trimmed = cut(tail, 0, tail.text.length - tail.text.trimStart().length);
	return { text: trimmed.text, entities: nestEntities([...trimmed.entities, ...mentionsIn(trimmed.text)]) };
}
