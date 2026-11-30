// The reply card's status line: the run under way and on which machine, when
// the analysis shown was made, why none can run (no machine online, a tunelo
// too old, the day's cap spent, …), and the runs
// left today. The stored analysis shows whatever the line says.
import type { ReplyLoad, ReplyRun } from "../data/reply-analyses-store.ts";
import type { ReplyCopy } from "./reply-copy-vi.ts";
import type { WorkMachine } from "./use-work-machine.ts";

export interface StatusLine {
	readonly text: string;
	readonly warn: boolean;
}

/** What the line says, the run first, then the machine, then the stored analysis. */
/** What the line reads of the machine: where it stands and its name. */
interface LineMachine {
	readonly status: WorkMachine["status"];
	readonly target: { readonly entry: { readonly name: string } } | null;
}

export function statusLine(t: ReplyCopy, load: ReplyLoad, run: ReplyRun | null, machine: LineMachine, done: string): StatusLine {
	const name = machine.target?.entry.name ?? "";
	if (run !== null) {
		switch (run.kind) {
			case "asking":
				return { text: t.reply.asking(run.machine.name), warn: false };
			case "running":
				return { text: t.reply.running(run.machine.name, run.model), warn: false };
			case "failed":
				return { text: t.reply.failed(run.error), warn: true };
			case "cap":
				return { text: t.reply.cap, warn: true };
			case "not_allowed":
				return { text: t.reply.notAllowed, warn: true };
			case "signed_out":
				return { text: t.reply.signedOut, warn: true };
			case "outdated":
				return { text: t.reply.outdated(name), warn: true };
		}
	}
	if (machine.status === "none") return { text: t.reply.noMachine, warn: true };
	if (machine.status === "outdated") return { text: t.reply.outdated(name), warn: true };
	if (load.status === "error") return { text: t.reply.loadFailed, warn: true };
	if (load.status === "loading") return { text: t.loading, warn: false };
	if (done !== "") return { text: done, warn: false };
	if (machine.status === "connecting") return { text: t.reply.connecting(name), warn: false };
	return { text: t.reply.none, warn: false };
}

export function ReplyStatus({ t, load, run, machine, done, onRetry }: { t: ReplyCopy; load: ReplyLoad; run: ReplyRun | null; machine: WorkMachine; done: string; onRetry: () => void }) {
	const line = statusLine(t, load, run, machine, done);
	const left = load.status === "ready" ? load.value : null;
	return (
		<>
			<p className="ra-status" role="status" data-tone={line.warn ? "warn" : undefined}>
				{line.text}
				{load.status === "error" && (
					<>
						{" "}
						<button type="button" className="btn btn-sm" onClick={onRetry}>
							{t.reply.retry}
						</button>
					</>
				)}
			</p>
			{/* The stored analysis's time stays visible under a machine notice. */}
			{done !== "" && line.text !== done && <p className="ra-status">{done}</p>}
			{left !== null && <p className="ra-status">{t.reply.runsLeft(left.runsLeft, left.opusRunsLeft)}</p>}
		</>
	);
}
