// A mention of you is seen once its message is on screen, as in Telegram, not
// only when the "@" button opens it. Kept out of the message list and out of
// the React Compiler's memoization: the list is in the startup bundle, and
// memoizing these two effects only grew it.
import { useEffect, useRef, useState, type RefObject } from "react";
import type { useServices } from "../data/services.tsx";

type Remote = ReturnType<typeof useServices>["remote"];

/** The messages the reader sees: those whose first half (or first half screen, for a tall one) is inside the list's visible area. */
function shownSeqs(element: HTMLElement): Set<number> {
	const view = element.getBoundingClientRect();
	const seqs = new Set<number>();
	for (const node of element.querySelectorAll<HTMLElement>("[data-seq]")) {
		const rect = node.getBoundingClientRect();
		const middle = rect.top + Math.min(rect.height, view.height) / 2;
		if (middle > view.bottom) break;
		if (middle >= view.top) seqs.add(Number(node.dataset.seq));
	}
	return seqs;
}

/**
 * Marks seen the unseen mentions of you that come into view: the server's list
 * of them is asked whenever their count moves, and checked again each time the
 * shown position (`shownSeq`) moves.
 */
export function useSeenMentions(
	scroller: RefObject<HTMLDivElement | null>,
	remote: Remote,
	chatId: number,
	topicId: number,
	reading: boolean,
	unseenMentions: number,
	shownSeq: number,
): void {
	"use no memo";
	const [mentionSeqs, setMentionSeqs] = useState<readonly number[]>([]);
	// Those already marked seen from this list, so a scroll does not mark them again.
	const markedMentions = useRef(new Set<number>());
	useEffect(() => {
		if (!reading || unseenMentions === 0) return;
		let current = true;
		remote.unreadMentions(chatId, topicId).then(
			(seqs) => {
				if (!current) return;
				markedMentions.current.clear();
				setMentionSeqs(seqs);
			},
			() => undefined,
		);
		return () => {
			current = false;
		};
	}, [reading, unseenMentions, chatId, topicId, remote]);
	useEffect(() => {
		const element = scroller.current;
		if (!reading || unseenMentions === 0 || element === null) return;
		const onScreen = shownSeqs(element);
		const seen = mentionSeqs.filter((seq) => onScreen.has(seq) && !markedMentions.current.has(seq));
		if (seen.length === 0) return;
		for (const seq of seen) markedMentions.current.add(seq);
		remote.readMentions(chatId, seen).catch(() => {
			for (const seq of seen) markedMentions.current.delete(seq);
		});
	}, [reading, unseenMentions, mentionSeqs, shownSeq, chatId, remote, scroller]);
}
