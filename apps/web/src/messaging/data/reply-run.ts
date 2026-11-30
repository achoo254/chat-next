// One run of a reply analysis on a machine: asked for (ChatAnalyze) and
// followed on the machine's link (ChatAnalyzeState) into the store, not by
// what shows it: the result is announced before the machine's DONE, and the
// user may leave the chat meanwhile. The machine answers only on the
// connection that asked, so the run is let go when that connection is lost
// (its result may still come: the store says so), and after a deadline
// whatever happened. It is also let go when it ends or
// when the machine changes (use-reply-assistant.ts), and nothing listens then.
import { ChatAnalyzeStatus, ErrorReason, type Frame } from "@achoo254/chat-proto/remote/remote";
import { RemoteError, type MachineLink } from "../../machines/link/machine-link.ts";
import type { ReplyAnalyses, ReplyRun, RunMachine, RunStart } from "./reply-analyses-store.ts";

/** The machine stops preparing and running the AI after 150 seconds; the rest is for reading the chat and storing the result. */
export const RUN_DEADLINE_MS = 240_000;

/** What a ChatAnalyzeState of the run `start` says; undefined for a frame of another chat or kind. */
export function runOf(body: Frame["body"], chatId: number, start: RunStart): ReplyRun | undefined {
	if (body.case !== "chatAnalyzeState" || body.value.chatId !== BigInt(chatId)) return undefined;
	const state = body.value;
	switch (state.state) {
		case ChatAnalyzeStatus.RUNNING:
			return { kind: "running", ...start, model: state.model };
		// With no analysis id a newer result was stored already, and the run ended all the same.
		case ChatAnalyzeStatus.DONE:
			return state.analysisId === 0n ? { kind: "superseded" } : { kind: "done", analysisId: Number(state.analysisId) };
		case ChatAnalyzeStatus.CAP_REACHED:
			return { kind: "cap" };
		// Only a tunelo before 3.46.0 wants work credentials: the newer one needs none.
		case ChatAnalyzeStatus.NO_CREDENTIALS:
			return { kind: "outdated" };
		case ChatAnalyzeStatus.NOT_ALLOWED:
			return { kind: "not_allowed" };
		case ChatAnalyzeStatus.SIGNED_OUT:
			return { kind: "signed_out" };
		default:
			return { kind: "failed", error: state.error };
	}
}

/** A machine's link as a run uses it; `hold` keeps it pinging (the machine closes a silent one) until its result runs. */
export interface RunTarget {
	readonly machine: RunMachine;
	readonly link: Pick<MachineLink, "onFrame" | "subscribe" | "snapshot" | "request">;
	readonly hold: () => () => void;
}

/**
 * Asks the machine to analyse the chat and follows the run until it ends;
 * `context` is what the owner pasted back from a repository's AI ("" for none).
 */
export function startRun(store: ReplyAnalyses, chatId: number, target: RunTarget, deep: boolean, context = ""): void {
	const { machine, link } = target;
	const start: RunStart = { machine, deep, startedAt: Date.now() };
	let followed = true;
	const release = target.hold();
	const offFrames = link.onFrame((body) => {
		const run = runOf(body, chatId, start);
		if (run === undefined) return;
		store.setRun(chatId, run);
		// Ended: what is stored, and the runs left (a failed one is counted too).
		if (run.kind !== "running") void store.refresh(chatId);
	});
	const offLink = link.subscribe(() => {
		if (link.snapshot().status.kind !== "open") store.loseRun(chatId);
	});
	const deadline = setTimeout(() => {
		store.setRun(chatId, { kind: "failed", error: "" });
		void store.refresh(chatId);
	}, RUN_DEADLINE_MS);
	store.markAsked(chatId, start.startedAt);
	store.beginRun(chatId, start, () => {
		followed = false;
		offFrames();
		offLink();
		clearTimeout(deadline);
		release();
	});
	// The first state comes only once the machine prepared the run: it may take as long as the run may.
	link.request({ case: "chatAnalyze", value: { chatId: BigInt(chatId), deep, context } }, RUN_DEADLINE_MS).catch((err: unknown) => {
		// Let go meanwhile (the connection was lost, another run began): what it says is over.
		if (!followed) return;
		const outdated = err instanceof RemoteError && err.reason === ErrorReason.UNSUPPORTED_REQUEST;
		store.setRun(chatId, outdated ? { kind: "outdated" } : { kind: "failed", error: "" });
	});
}
