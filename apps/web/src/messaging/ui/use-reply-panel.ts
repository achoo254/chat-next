// Whether the AI panel shows the reply assistant's suggestions in place of
// the AI's conversation. When the panel opens for a chat they show by
// themselves if a message waits for the user's answer and the user has not
// asked the AI about the chat since it came (kept on this device); otherwise,
// and whenever the panel opened with a question, they stay folded under their
// bar. A question sent folds them. An analysis that comes while they are
// folded only marks the bar: nothing opens under the user's hands. The state
// lives with the panel, so the session's first question does not bring back
// drafts thrown away.
import { useState } from "react";
import type { Chat } from "@achoo254/chat-core";
import { parseAnalysis, type AnalysisResult } from "../data/reply-analysis.ts";
import type { ChatAnalysisState, ContactProfile } from "../data/reply-assistant-api.ts";
import { analysisIdOf, type ReplyChat } from "../data/reply-analyses-store.ts";
import { useMessage, useServices, useUser, useWindow } from "../data/services.tsx";
import type { WindowItem } from "../data/store.ts";
import { replyPeopleIds } from "./reply-analysis-parts.tsx";
import { useReplyChat } from "./use-reply-assistant.ts";

/** Chats whose last asked message this device keeps. */
const ASKED_MAX = 200;

function askedKey(selfId: number): string {
	return `chat:ai-asked:${selfId}`;
}

function askedChats(selfId: number): [number, number][] {
	try {
		const kept: unknown = JSON.parse(window.localStorage.getItem(askedKey(selfId)) ?? "[]");
		return Array.isArray(kept) ? kept.filter((x): x is [number, number] => Array.isArray(x) && typeof x[0] === "number" && typeof x[1] === "number") : [];
	} catch {
		return [];
	}
}

/** The chat's newest message when the user last asked the AI about the chat on this device; 0 for never. */
export function askedSeq(selfId: number, chatId: number): number {
	return askedChats(selfId).find(([id]) => id === chatId)?.[1] ?? 0;
}

export function rememberAsked(selfId: number, chatId: number, seq: number): void {
	try {
		const others = askedChats(selfId).filter(([id]) => id !== chatId);
		window.localStorage.setItem(askedKey(selfId), JSON.stringify([[chatId, seq], ...others].slice(0, ASKED_MAX)));
	} catch {
		// Storage off: the suggestions may open again for the same message.
	}
}

/**
 * The newest message that waits for the user's answer: one no analysis read
 * yet, or the one the stored drafts answer (the server's `pending` ends once a
 * message is analysed, answered or not); 0 for none.
 */
export function waitingSeq(state: ChatAnalysisState, result: AnalysisResult | null): number {
	return Math.max(state.pendingSeqs.at(-1) ?? 0, ...(result?.drafts.map((draft) => draft.replyToSeq) ?? []));
}

/**
 * The user's newest message among those loaded, in the topic of message `waiting` (a group with topics: what they
 * wrote in another one answers nothing here; every topic counts while that message is not loaded); 0 for none.
 */
export function ownNewestSeq(items: readonly WindowItem[], selfId: number, waiting: number): number {
	const messages = items.flatMap((item) => (item.kind === "message" ? [item.message] : []));
	const topic = messages.find((message) => message.seq === waiting)?.topicId;
	return Math.max(0, ...messages.filter((message) => message.fromId === selfId && (topic === undefined || message.topicId === topic)).map((message) => message.seq));
}

export interface ReplyPerson {
	/** 0 when not known. */
	readonly id: number;
	/** The name in the user's contacts, else the account's; "" when not known. */
	readonly name: string;
	readonly profile: ContactProfile | undefined;
}

export interface ReplyPeople {
	/** Whom to answer: who waits, else whose analysis it is, else the private chat's other person. */
	readonly asker: ReplyPerson;
	/** Who the analysis is about; its words are about nobody else. The name may be the analysis's own. */
	readonly analysed: ReplyPerson;
	/** Messages wait that the analysis has not read. */
	readonly unread: boolean;
	/** The analysis is about `asker`. */
	readonly same: boolean;
	readonly result: AnalysisResult | null;
}

function usePerson(id: number, state: ChatAnalysisState | null): ReplyPerson {
	const user = useUser(id);
	const profile = id === 0 ? undefined : state?.profiles.find((p) => p.userId === id);
	return { id, name: profile?.displayName ?? user?.name ?? "", profile };
}

/** Who waits and whose analysis is stored, kept apart, and the analysis's result. */
export function useReplyPeople(chat: Pick<Chat, "id" | "type" | "peerUserId">, reply: ReplyChat): ReplyPeople {
	const state = reply.load.status === "ready" ? reply.load.value : null;
	const result = state?.analysis ? parseAnalysis(state.analysis.resultJson) : null;
	const newest = state?.pendingSeqs.at(-1) ?? 0;
	const said = state?.newestPendingFromId ?? 0;
	// An older server does not say who sent it: the message does, once loaded.
	const message = useMessage(chat.id, said === 0 ? newest : 0);
	const ids = replyPeopleIds({
		pending: newest !== 0,
		// Read before messages changed, or by an earlier opening of the chat: someone else may wait by now.
		sender: reply.outdated || !reply.current ? 0 : said || (message?.fromId ?? 0),
		result,
		privatePeer: chat.type === "private" ? chat.peerUserId : 0,
	});
	const asker = usePerson(ids.asker, state);
	const analysed = usePerson(ids.analysed, state);
	return {
		asker,
		analysed: { ...analysed, name: analysed.name || (result?.asker.name ?? "") },
		unread: newest !== 0,
		same: ids.asker !== 0 && ids.asker === ids.analysed,
		result,
	};
}

export interface ReplyPanel {
	/** The chat has suggestions to show or fold (a Telegram chat the server lets be analysed). */
	readonly available: boolean;
	readonly open: boolean;
	/** An analysis came while folded, not looked at yet. */
	readonly unseen: boolean;
	readonly toggle: () => void;
	readonly fold: () => void;
	/** The user's question went to the AI: the messages up to now are dealt with. */
	readonly asked: (topSeq: number) => void;
	/** Drafts thrown away in this panel, as "analysis:index". */
	readonly dropped: ReadonlySet<string>;
	readonly drop: (draft: string) => void;
}

/** `enabled`: a Telegram chat not hidden from AI; `asking`: the panel opened with a question or a message to ask about. */
export function useReplyPanel(chatId: number, enabled: boolean, asking: boolean): ReplyPanel {
	const { store, self } = useServices();
	const [, reply] = useReplyChat(chatId);
	// Whether the user answered is read from the chat's messages: nothing is decided before they are there.
	const messagesReady = useWindow(chatId)?.status === "ready";
	const [mode, setMode] = useState<"undecided" | "open" | "folded">(asking ? "folded" : "undecided");
	/** The analysis last shown, or there when the panel opened; null before the first read. */
	const [seen, setSeen] = useState<number | null>(null);
	const [dropped, setDropped] = useState<ReadonlySet<string>>(() => new Set());

	const available = enabled && reply.load.status !== "refused";
	const open = available && mode === "open";
	const analysisId = analysisIdOf(reply.load);
	if (enabled && reply.current && reply.load.status === "ready") {
		if (mode === "undecided" && messagesReady) {
			const state = reply.load.value;
			const waiting = waitingSeq(state, state.analysis === null ? null : parseAnalysis(state.analysis.resultJson));
			const dealtWith = Math.max(askedSeq(self.id, chatId), ownNewestSeq(store.items(chatId), self.id, waiting));
			setMode(waiting > dealtWith ? "open" : "folded");
		}
		if (seen === null || (open && seen !== analysisId)) setSeen(analysisId);
	}

	return {
		available,
		open,
		unseen: available && !open && seen !== null && analysisId !== seen && analysisId !== 0,
		toggle: () => setMode(open ? "folded" : "open"),
		fold: () => setMode("folded"),
		asked: (topSeq) => rememberAsked(self.id, chatId, topSeq),
		dropped,
		drop: (draft) => setDropped((current) => new Set(current).add(draft)),
	};
}
