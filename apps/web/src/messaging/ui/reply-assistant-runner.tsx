// Keeps the opened chat's stored analysis current (read when the chat opens,
// and again when an analysis is stored on any device or a contact profile
// changes) and asks the user's machine for one reply
// analysis when something waits for an answer, unless the chat's analyses run
// only when the user asks (its setting or the default): once per opening, and not again
// when the chat is opened anew within 30 seconds. What an earlier opening read
// shows at once, but only what this one read decides: another device may have
// analysed the chat meanwhile. Draws nothing.
//
// Opening a chat only reads its stored analysis from the server; the machines'
// link (and the device keys it keeps) is set up only when that analysis says
// something waits, so most openings never touch a machine.
import { EventKeys } from "@achoo254/chat-core";
import { useEffect, useEffectEvent, useState } from "react";
import { eventsOf } from "../data/contact-profiles.ts";
import { runningOn, shouldAnalyze } from "../data/reply-analyses-store.ts";
import { useServices } from "../data/services.tsx";
import { useReplyAssistant, useReplyChat } from "./use-reply-assistant.ts";

export default function ReplyAssistantRunner({ chatId }: { chatId: number }) {
	const events = eventsOf(useServices());
	const [store, chat] = useReplyChat(chatId);
	// This opening read the stored analysis at least once.
	const [opened, setOpened] = useState(false);
	// The newest read succeeded, and nothing was announced since.
	const [current, setCurrent] = useState(false);
	// Asked (or decided not to ask) once for this opening of the chat.
	const [asked, setAsked] = useState(false);
	useEffect(() => {
		let open = true;
		const read = () => {
			void store.refresh(chatId).then((done) => {
				if (!open) return;
				setCurrent(done);
				if (done) setOpened(true);
			});
		};
		const readAgain = () => {
			setCurrent(false);
			read();
		};
		read();
		const offs = [events?.subscribe(EventKeys.chatAnalysis(chatId), readAgain), events?.subscribe(EventKeys.contactProfiles, readAgain)];
		return () => {
			open = false;
			for (const off of offs) off?.();
			store.leave(chatId);
		};
	}, [store, events, chatId]);
	const pending = opened && chat.load.status === "ready" && chat.load.value.pending && chat.load.value.trigger === "open";
	return pending ? <PendingRunner chatId={chatId} wanted={current && !asked} onAsked={() => setAsked(true)} /> : null;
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
