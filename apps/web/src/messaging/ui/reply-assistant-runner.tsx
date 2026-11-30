// Keeps the opened chat's stored analysis current (read when the chat opens,
// and again when an analysis is stored on any device, a contact profile
// changes, messages it has not read come, change or go, or the account was
// synced anew) and asks the user's machine for one reply
// analysis when something waits for an answer, unless the chat's analyses run
// only when the user asks (its setting or the default): once per opening, and not again
// when the chat is opened anew within 30 seconds. What an earlier opening read
// shows at once, but only what this one read decides: another device may have
// analysed the chat meanwhile. Messages that come while the chat is open show
// who waits but spend no run, whatever is announced later. Draws nothing.
//
// Opening a chat only reads its stored analysis from the server; the machines'
// link (and the device keys it keeps) is set up only when that analysis says
// something waits, so most openings never touch a machine.
import { EventKeys } from "@achoo254/chat-core";
import { useEffect, useEffectEvent, useState } from "react";
import { eventsOf, profilesStore } from "../data/contact-profiles.ts";
import { runningOn, shouldAnalyze, type ReplyLoad } from "../data/reply-analyses-store.ts";
import { useServices } from "../data/services.tsx";
import { useReplyAssistant, useReplyChat } from "./use-reply-assistant.ts";

/** Messages that change within this time are followed with one read. */
const MESSAGES_GATHER_MS = 400;

export default function ReplyAssistantRunner({ chatId }: { chatId: number }) {
	const services = useServices();
	const events = eventsOf(services);
	const profiles = profilesStore(services.transport, services.self.id);
	const [store, chat] = useReplyChat(chatId);
	// Something waited when this opening first read the stored analysis, and still did at the newest read.
	const [waited, setWaited] = useState(false);
	// The newest read succeeded, and nothing was announced since.
	const [current, setCurrent] = useState(false);
	// Asked (or decided not to ask) once for this opening of the chat.
	const [asked, setAsked] = useState(false);
	useEffect(() => {
		let open = true;
		let decided = false;
		const read = () => {
			void store.refresh(chatId).then((done) => {
				if (!open) return;
				setCurrent(done);
				if (!done) return;
				const { load } = store.get(chatId);
				const pending = load.status === "ready" && load.value.pending;
				const first = !decided;
				decided = true;
				setWaited((was) => (first ? pending : was && pending));
			});
		};
		const readAgain = () => {
			setCurrent(false);
			read();
		};
		// These show what changed; only read() decides about a run.
		const show = () => void store.refresh(chatId);
		// Who waits may have changed with the messages that were missed.
		const showAnew = () => void store.refresh(chatId, true);
		// One read at a time: messages that come during it are followed with one more after it.
		let following = false;
		let more = false;
		let gathering: ReturnType<typeof setTimeout> | undefined;
		const follow = () => {
			following = true;
			gathering = setTimeout(() => {
				more = false;
				void store.refresh(chatId, true).then(() => {
					following = false;
					if (open && more) follow();
				});
			}, MESSAGES_GATHER_MS);
		};
		const followMessages = (keys: readonly string[]) => {
			if (!keys.some((key) => unreadMessage(key, chatId, store.get(chatId).load))) return;
			if (following) more = true;
			else follow();
		};
		read();
		const offs = [
			events?.subscribe(EventKeys.chatAnalysis(chatId), readAgain),
			events?.subscribe(EventKeys.contactProfiles, readAgain),
			events?.subscribe(EventKeys.hiddenFromAi, show),
			events?.subscribe(EventKeys.accountReset, showAnew),
			events?.subscribeBatches(followMessages),
			profiles.onWrite(show),
		];
		return () => {
			open = false;
			clearTimeout(gathering);
			for (const off of offs) off?.();
			store.leave(chatId);
		};
	}, [store, profiles, events, chatId]);
	const pending = waited && chat.load.status === "ready" && chat.load.value.pending && chat.load.value.trigger === "open";
	return pending ? <PendingRunner chatId={chatId} wanted={current && !asked} onAsked={() => setAsked(true)} /> : null;
}

/**
 * Whether a change hint is of a message of the chat that its stored analysis has not read; with no analysis, one that
 * waits or is newer. Any message counts until the analysis is read: the read under way may be older than it.
 */
function unreadMessage(key: string, chatId: number, load: ReplyLoad): boolean {
	const prefix = EventKeys.message(chatId, 0).slice(0, -1);
	if (load.status === "refused" || !key.startsWith(prefix)) return false;
	if (load.status !== "ready") return true;
	const { analysis, pendingSeqs } = load.value;
	return Number(key.slice(prefix.length)) > (analysis?.throughSeq ?? (pendingSeqs[0] ?? 1) - 1);
}

function PendingRunner({ chatId, wanted, onAsked }: { chatId: number; wanted: boolean; onAsked: () => void }) {
	const { store, chat, machine, analyze } = useReplyAssistant(chatId);
	const ready = machine.status === "ready";
	const ask = useEffectEvent(() => {
		onAsked();
		const running = runningOn(chat.run) !== null;
		if (shouldAnalyze({ pending: true, running, lastAskedAt: store.lastAskedAt(chatId), now: Date.now() })) analyze(false);
	});
	useEffect(() => {
		if (ready && wanted) ask();
	}, [ready, wanted]);
	return null;
}
