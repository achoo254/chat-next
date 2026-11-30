// Whether this machine has work credentials, as each heartbeat says. The
// answer is the last one kept: a heartbeat never waits for the folder. It is
// checked again in the background (work-credentials-status.ts, in a process
// that can be killed), one check at a time, when it is a minute old or when
// the folder set on this machine changes; a folder just set is not ready
// before its own check says so. A change is told at once.
import type { WorkCredentialsStatus } from "../mcp/work-facts/work-credentials-status.ts";

export const FLAG_TTL_MS = 60_000;

export interface WorkCredentialsFlagDeps {
	/** The folder set on this machine, from tunelo's own config folder; "" when none is. */
	folder: () => string;
	check: () => Promise<WorkCredentialsStatus>;
	now?: () => number;
}

export class WorkCredentialsFlag {
	private last: { at: number; folder: string; status: WorkCredentialsStatus } | undefined;
	private checking: Promise<WorkCredentialsStatus> | undefined;
	private listener: (() => void) | undefined;
	private told = false;

	constructor(private readonly deps: WorkCredentialsFlagDeps) {}

	/** Calls `listener` when the answer changes; undefined to stop. */
	onChange(listener: (() => void) | undefined): void {
		this.listener = listener;
	}

	/** The last answer, for the folder set now; starts a check when it is old. */
	ready(): boolean {
		if (!this.fresh()) void this.refresh();
		return (this.told = this.answer());
	}

	/** The status a run starts from: a fresh one that is ready, else a new check. */
	async current(): Promise<WorkCredentialsStatus> {
		return this.last && this.fresh() && this.last.status.ready ? this.last.status : this.refresh();
	}

	/** Checks now, or joins the check running; one for another folder is followed by a check of the folder set now. */
	refresh(): Promise<WorkCredentialsStatus> {
		this.checking ??= this.check().finally(() => {
			this.checking = undefined;
		});
		return this.checking;
	}

	private async check(): Promise<WorkCredentialsStatus> {
		for (;;) {
			const folder = this.deps.folder();
			const status = await this.deps.check();
			if (folder !== this.deps.folder()) continue;
			this.last = { at: this.now(), folder, status };
			if (this.answer() !== this.told) this.listener?.();
			return status;
		}
	}

	private answer(): boolean {
		return this.last?.folder === this.deps.folder() && this.last.status.ready;
	}

	private fresh(): boolean {
		return this.last?.folder === this.deps.folder() && this.now() - this.last.at < FLAG_TTL_MS;
	}

	private now(): number {
		return (this.deps.now ?? Date.now)();
	}
}
