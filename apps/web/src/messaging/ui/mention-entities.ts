// Mentions typed in the message box: a member picked from the "@" list goes into the text as
// "@Name " and is remembered here; when the message is sent, every "@Name" of a picked member
// still standing in the text becomes a mention_name entity pointing at them. One edited away
// is plain text again, as in Telegram, where a mention is the name the user picked.
import type { MessageEntity } from "@achoo254/chat-core";

/** A member picked from the "@" list: the name put in the text and who it points at. */
export interface PickedMention {
	readonly name: string;
	readonly userId: number;
}

/** The members a message mentions by "@Name", for an edit of it to keep. */
export function mentionsOf(message: { readonly text: string; readonly entities: readonly MessageEntity[] }): PickedMention[] {
	return message.entities.flatMap(({ type, offset, length, userId }) => {
		const shown = message.text.slice(offset, offset + length);
		return type === "mention_name" && userId !== undefined && shown.startsWith("@") ? [{ name: shown.slice(1), userId }] : [];
	});
}

/** A letter, a digit or "_": the name goes on, so "@An" is not a mention inside "@Anh". */
const WORD = /[\p{L}\p{N}_]/u;

/**
 * The mention_name entities of text for the picked members: each "@Name" at the start or
 * after a space, not followed by more of a word; longer names first, so "@An Bình" is not
 * taken as "@An". Offsets in UTF-16 code units, as JavaScript strings count; ordered, never
 * overlapping.
 */
export function mentionEntities(text: string, picked: readonly PickedMention[]): MessageEntity[] {
	const byLength = [...new Map(picked.map((p) => [`${p.name}\u0000${p.userId}`, p])).values()].sort(
		(a, b) => b.name.length - a.name.length,
	);
	const taken: MessageEntity[] = [];
	const overlaps = (start: number, end: number) => taken.some((e) => start < e.offset + e.length && e.offset < end);
	for (const p of byLength) {
		if (p.name === "") continue;
		const token = `@${p.name}`;
		for (let at = text.indexOf(token); at !== -1; at = text.indexOf(token, at + 1)) {
			const end = at + token.length;
			const before = at === 0 ? "" : text.charAt(at - 1);
			if (before !== "" && !/\s/.test(before)) continue;
			if (end < text.length && WORD.test(text.charAt(end))) continue;
			if (overlaps(at, end)) continue;
			taken.push({ type: "mention_name", offset: at, length: token.length, userId: p.userId });
		}
	}
	return taken.sort((a, b) => a.offset - b.offset);
}
