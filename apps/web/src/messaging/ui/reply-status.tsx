// The status beside the reply card's buttons: the run under way and on which
// machine, how it ended, why none can run now (no machine online, one still
// connecting, a tunelo too old, the day's cap spent, …), when the analysis
// shown was made, and the runs left today. The stored analysis shows whatever
// the lines say.
import { useNow } from "../../machines/use-machines.ts";
import type { ReplyLoad, ReplyRun } from "../data/reply-analyses-store.ts";
import type { ReplyCopy } from "./reply-copy-vi.ts";
import { useReplyCopy } from "./use-reply-copy.ts";
import type { WorkMachine } from "./use-work-machine.ts";

export interface StatusLine {
	readonly text: string;
	readonly warn: boolean;
}

/** What the lines read of the machine: where it stands and its name. */
interface LineMachine {
	readonly status: WorkMachine["status"];
	readonly target: { readonly entry: { readonly name: string } } | null;
}

/** How a run goes or ended; null for none, and for one whose result is stored (the analysis's own line says so). */
export function runNotice(t: ReplyCopy, run: ReplyRun | null, machineName = ""): StatusLine | null {
	switch (run?.kind) {
		case undefined:
		case "done":
			return null;
		case "asking":
			return { text: t.reply.asking(run.machine.name), warn: false };
		case "running":
			return { text: t.reply.running(run.machine.name, run.model), warn: false };
		case "failed":
			return { text: t.reply.failed(run.error), warn: true };
		case "superseded":
			return { text: t.reply.superseded, warn: false };
		case "lost":
			return { text: t.reply.lost, warn: true };
		case "cap":
			return { text: t.reply.cap, warn: true };
		case "not_allowed":
			return { text: t.reply.notAllowed, warn: true };
		case "signed_out":
			return { text: t.reply.signedOut, warn: true };
		case "outdated":
			return { text: t.reply.outdated(machineName), warn: true };
	}
}

/** Why no run may be asked for now; null when one may (or one is under way, which says so itself). */
export function blockedLine(t: ReplyCopy, load: ReplyLoad, machine: LineMachine): StatusLine | null {
	const name = machine.target?.entry.name ?? "";
	switch (machine.status) {
		case "none":
			return { text: t.reply.noMachine, warn: true };
		case "outdated":
			return { text: t.reply.outdated(name), warn: true };
		case "connecting":
			return { text: t.reply.connecting(name), warn: false };
		case "loading":
			return { text: t.loading, warn: false };
		case "ready":
			break;
	}
	return load.status === "ready" && load.value.runsLeft === 0 ? { text: t.reply.cap, warn: true } : null;
}

/** Every line, most telling first, none twice: the run, why none can run, the stored analysis. */
export function statusLines(t: ReplyCopy, load: ReplyLoad, run: ReplyRun | null, machine: LineMachine, done: string): StatusLine[] {
	const active = run?.kind === "asking" || run?.kind === "running";
	const lines: StatusLine[] = [];
	const add = (line: StatusLine | null) => {
		if (line !== null && !lines.some((other) => other.text === line.text)) lines.push(line);
	};
	add(runNotice(t, run, machine.target?.entry.name ?? ""));
	if (!active) add(blockedLine(t, load, machine));
	if (load.status === "error") add({ text: t.reply.loadFailed, warn: true });
	if (load.status === "loading" && lines.length === 0) add({ text: t.loading, warn: false });
	if (done !== "") add({ text: done, warn: false });
	if (lines.length === 0) add({ text: t.reply.none, warn: false });
	return lines;
}

/** The seconds since `since` (this device's clock, ms), counted on screen only: a screen reader hears the status, not each second. */
export function Elapsed({ since }: { since: number }) {
	const t = useReplyCopy();
	const now = useNow(1000);
	return (
		<span className="ra-elapsed" aria-hidden="true">
			{t.reply.seconds(Math.max(0, Math.floor((now - since) / 1000)))}
		</span>
	);
}

export function ReplyStatus({ t, load, run, machine, done, onRetry }: { t: ReplyCopy; load: ReplyLoad; run: ReplyRun | null; machine: WorkMachine; done: string; onRetry: () => void }) {
	const left = load.status === "ready" ? load.value : null;
	return (
		<>
			<div role="status">
				{statusLines(t, load, run, machine, done).map((line) => (
					<p key={line.text} className="ra-status" data-tone={line.warn ? "warn" : undefined}>
						{line.text}
					</p>
				))}
			</div>
			{load.status === "error" && (
				<div className="ra-actions">
					<button type="button" className="btn btn-sm" onClick={onRetry}>
						{t.reply.retry}
					</button>
				</div>
			)}
			{left !== null && left.runsLeft > 0 && (
				<p className="ra-status">
					{t.reply.runsLeft(left.runsLeft, left.opusRunsLeft)}
					{left.opusRunsLeft === 0 && ` · ${t.reply.deepCap}`}
				</p>
			)}
		</>
	);
}
