// The formatting of unsent composer text, kept in this browser beside the
// draft itself (data/drafts.ts, which keeps the text alone for the chat list)
// and removed with it on sign-out: its key starts as the draft's does. It is
// stored with the text it belongs to, so a draft written elsewhere (the AI
// panel) never takes the formatting of the one before.
import type { MessageEntity } from "@achoo254/chat-core";
import { FORMAT_TYPES } from "../../components/text-formats.ts";

const NONE: readonly MessageEntity[] = [];

const keyOf = (userId: number, chatId: number, topicId: number): string => `chat:draft:${userId}:${chatId}:${topicId}:formats`;

function toFormat(value: unknown): MessageEntity[] {
	if (typeof value !== "object" || value === null) return [];
	const { type, offset, length, url, language } = value as Record<string, unknown>;
	const known = FORMAT_TYPES.find((name) => name === type);
	if (known === undefined || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length)) return [];
	return [
		{
			type: known,
			offset: offset as number,
			length: length as number,
			...(typeof url === "string" ? { url } : {}),
			...(typeof language === "string" ? { language } : {}),
		},
	];
}

/** The formatting kept for this draft's text; none when it is another text's. */
export function draftFormats(userId: number, chatId: number, topicId: number, text: string): readonly MessageEntity[] {
	if (text === "") return NONE;
	try {
		const stored: unknown = JSON.parse(window.localStorage.getItem(keyOf(userId, chatId, topicId)) ?? "null");
		if (typeof stored !== "object" || stored === null || !("text" in stored) || !("formats" in stored)) return NONE;
		return stored.text === text && Array.isArray(stored.formats) ? stored.formats.flatMap(toFormat) : NONE;
	} catch {
		return NONE;
	}
}

/** Keeps the formatting of the draft's text. */
export function keepDraftFormats(userId: number, chatId: number, topicId: number, text: string, formats: readonly MessageEntity[]): void {
	const key = keyOf(userId, chatId, topicId);
	try {
		if (formats.length === 0) window.localStorage.removeItem(key);
		else window.localStorage.setItem(key, JSON.stringify({ text, formats }));
	} catch {
		// Quota or blocked storage: the draft comes back without its formatting.
	}
}
