// The live side of the reply assistant for one Telegram chat: the stored
// analysis (kept current by reply-assistant-runner.tsx while the chat is
// open), the machine that runs one, and how its run goes. `analyze` asks for a run, followed apart from any component
// (reply-run.ts); nothing of the result goes through the machine's link: once
// stored, every device reads it from the server.
import { useEffect, useSyncExternalStore } from "react";
import { useHub } from "../../machines/use-machines.ts";
import { replyAnalyses, runningOn, type ReplyAnalyses, type ReplyChat } from "../data/reply-analyses-store.ts";
import { startRun } from "../data/reply-run.ts";
import { useServices } from "../data/services.tsx";
import { useWorkMachine, type WorkMachine } from "./use-work-machine.ts";

/** The chat's reply analysis as the store holds it; touches no machine and reads nothing itself. */
export function useReplyChat(chatId: number): [ReplyAnalyses, ReplyChat] {
	const { transport, self } = useServices();
	const store = replyAnalyses(transport, self.id);
	const chat = useSyncExternalStore(
		(listener) => store.subscribe(chatId, listener),
		() => store.get(chatId),
	);
	return [store, chat];
}

export interface ReplyAssistant {
	readonly store: ReplyAnalyses;
	readonly chat: ReplyChat;
	readonly machine: WorkMachine;
	/**
	 * Asks the machine for a run; `deep` asks for the strong model, `context` is what the owner pasted
	 * back from a repository's AI ("" for none). False, and nothing asked, without a ready machine.
	 */
	readonly analyze: (deep: boolean, context?: string) => boolean;
}

export function useReplyAssistant(chatId: number): ReplyAssistant {
	const { self } = useServices();
	const [store, chat] = useReplyChat(chatId);
	const hub = useHub();
	const running = runningOn(chat.run)?.ref ?? "";
	const work = useWorkMachine(self.id, running);

	// The run's machine went offline: its run is no longer waited for, and what became of it is not known.
	const target = work.target;
	const ref = target?.entry.ref ?? "";
	useEffect(() => {
		if (running !== "" && ref !== "" && ref !== running) store.loseRun(chatId);
	}, [store, chatId, running, ref]);

	const pick = (picked: string) => {
		// What another machine said or still does no longer counts.
		if (picked !== ref) store.setRun(chatId, null);
		work.pick(picked);
	};
	const analyze = (deep: boolean, context = "") => {
		if (target === null || work.status !== "ready") return false;
		startRun(store, chatId, { machine: { ref, name: target.entry.name }, link: target.link, hold: () => hub.hold(ref) }, deep, context);
		return true;
	};

	return { store, chat, machine: { ...work, pick }, analyze };
}
