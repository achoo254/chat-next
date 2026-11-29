// The live side of the reply assistant for one Telegram chat: the stored
// analysis (read when the chat opens and again on UpdateChatAnalysis), the
// machine with the work credentials that runs one, and what that machine says
// of its run (ChatAnalyzeState). `analyze` asks for a run (ChatAnalyze);
// nothing of the result goes through the machine's link: once stored, every
// device reads it from the server.
import { EventKeys } from "@achoo254/chat-core";
import { ChatAnalyzeStatus, ErrorReason, type Frame } from "@achoo254/chat-proto/remote/remote";
import { useEffect, useSyncExternalStore } from "react";
import { RemoteError } from "../../machines/link/machine-link.ts";
import { eventsOf } from "../data/contact-profiles.ts";
import { replyAnalyses, type ReplyAnalyses, type ReplyChat, type ReplyRun } from "../data/reply-analyses-store.ts";
import { useServices } from "../data/services.tsx";
import { useWorkMachine, type WorkMachine } from "./use-work-machine.ts";

/** What a ChatAnalyzeState says, for the run's line; undefined for a frame of another chat or kind. */
export function runOf(body: Frame["body"], chatId: number): ReplyRun | null | undefined {
	if (body.case !== "chatAnalyzeState" || body.value.chatId !== BigInt(chatId)) return undefined;
	const state = body.value;
	switch (state.state) {
		case ChatAnalyzeStatus.RUNNING:
			return { kind: "running", machine: "", model: state.model };
		case ChatAnalyzeStatus.DONE:
			return null;
		case ChatAnalyzeStatus.CAP_REACHED:
			return { kind: "cap" };
		case ChatAnalyzeStatus.NO_CREDENTIALS:
			return { kind: "no_credentials" };
		case ChatAnalyzeStatus.NOT_ALLOWED:
			return { kind: "not_allowed" };
		case ChatAnalyzeStatus.SIGNED_OUT:
			return { kind: "signed_out" };
		default:
			return { kind: "failed", error: state.error };
	}
}

export interface ReplyAssistant {
	readonly store: ReplyAnalyses;
	readonly chat: ReplyChat;
	readonly machine: WorkMachine;
	/** Asks the machine for a run; `deep` asks for the strong model. Does nothing without a ready machine. */
	readonly analyze: (deep: boolean) => void;
}

export function useReplyAssistant(chatId: number): ReplyAssistant {
	const services = useServices();
	const store = replyAnalyses(services.transport);
	const machine = useWorkMachine(services.self.id);
	const events = eventsOf(services);
	const chat = useSyncExternalStore(
		(listener) => store.subscribe(chatId, listener),
		() => store.get(chatId),
	);

	// The stored analysis: read when the chat opens, again whenever one was stored (any device asked).
	useEffect(() => {
		void store.refresh(chatId);
		return events?.subscribe(EventKeys.chatAnalysis(chatId), () => void store.refresh(chatId));
	}, [store, events, chatId]);

	// The machine's word on the run, whoever asked for it from this device.
	const link = machine.target?.link ?? null;
	const name = machine.target?.entry.name ?? "";
	useEffect(() => {
		if (link === null) return;
		return link.onFrame((body) => {
			const run = runOf(body, chatId);
			if (run === undefined) return;
			store.setRun(chatId, run?.kind === "running" ? { ...run, machine: name } : run);
			if (run === null) void store.refresh(chatId);
		});
	}, [link, store, chatId, name]);

	const analyze = (deep: boolean) => {
		const target = machine.target;
		if (target === null || machine.status !== "ready") return;
		store.markAsked(chatId, Date.now());
		store.setRun(chatId, { kind: "asking", machine: target.entry.name });
		target.link.request({ case: "chatAnalyze", value: { chatId: BigInt(chatId), deep } }).catch((err: unknown) => {
			const outdated = err instanceof RemoteError && err.reason === ErrorReason.UNSUPPORTED_REQUEST;
			store.setRun(chatId, outdated ? { kind: "outdated" } : { kind: "failed", error: "" });
		});
	};

	return { store, chat, machine, analyze };
}
