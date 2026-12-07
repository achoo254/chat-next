// The «Tình báo» bot's AI checks (ADR 0039, 0044) on this machine: every
// 30 s, while the machine is online, it asks the server for a job naming it
// (the owner pressed «Nhờ AI đối chiếu» under a news item and this machine
// reads that kind of news). A job runs as one read-only AI turn, the same
// way as a metric board analysis (reply-assistant/read-only-turn.ts), with
// tunelo's MCP limited to searching the owner's chats, and it may also read
// files: Read, Grep and Glob in the folders the owner lets AI use, never a
// closed or sensitive folder or a secret file, under the guard of a Chat
// conversation's read-only session (providers/claude/files-turn.ts). Nothing
// is written, run or fetched. The dependency names of those folders
// (arch-intel/arch-profile.ts) come in the prompt as a place to start. The plain-text result goes
// back to the server, which puts it in the bot's message; a check that
// cannot be done is posted as failed. Neither the item nor the result is
// logged.
import { join } from "node:path";
import { INTEL_TRIAGE_READ_ONLY_TOOLS, readOnlyExposedNames } from "../mcp/read-only-scope.ts";
import type { TurnFiles } from "../providers/claude/files-turn.ts";
import type { ReadOnlyRunner } from "../providers/read-only-runners.ts";
import { type ClaudeAccess, type TurnTicket, runReadOnlyTurn } from "../reply-assistant/read-only-turn.ts";
import { RunDeadline } from "../reply-assistant/run-deadline.ts";
import type { TriageJob } from "./intel-triage-machine-api.ts";
import { triageAnswer, triagePrompt } from "./triage-prompt.ts";

/** The server calls, with the machine secret. */
export interface IntelTriageApi {
	claim(): Promise<TriageJob | undefined>;
	post(jobId: number, outcome: { result: string } | { failed: true }): Promise<void>;
}

export interface IntelTriageDeps {
	/** The machine's AIs that can run a read-only turn (providers/read-only-runners.ts). */
	runners: () => readonly ReadOnlyRunner[];
	issueTicket(label: string): TurnTicket;
	/** The dependency names of the folders AI may use on this machine. */
	dependencyNames: () => readonly string[];
	/** The folders AI may read on this machine and the guard's checks; no folder: no file is read. */
	files: () => TurnFiles;
	/** tunelo's data folder (scratch files). */
	dataDir: string;
	log: (line: string) => void;
	now?: () => number;
}

/** How often the server is asked for a job. */
export const TRIAGE_TICK_MS = 30_000;
/** One check, both tries; the lease (10 minutes) bounds it too. */
export const TRIAGE_DEADLINE_MS = 8 * 60_000;
/** Kept from the lease for posting the result. */
const POST_MARGIN_MS = 30_000;

export class IntelTriage {
	private api: IntelTriageApi | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private busy = false;
	private readonly now: () => number;

	constructor(private readonly deps: IntelTriageDeps) {
		this.now = deps.now ?? Date.now;
	}

	/** Wired once the machine is registered with the chat server (undefined: offline). */
	setApi(api: IntelTriageApi | undefined): void {
		this.api = api;
	}

	start(tickMs = TRIAGE_TICK_MS): void {
		this.timer = setInterval(() => void this.tick(), tickMs);
		this.timer.unref?.();
	}

	stop(): void {
		clearInterval(this.timer);
	}

	/** Takes one job, if any, runs it and posts the outcome; never rejects. */
	async tick(): Promise<void> {
		const api = this.api;
		if (!api || this.busy) return;
		this.busy = true;
		try {
			let job: TriageJob | undefined;
			try {
				job = await api.claim();
			} catch (err) {
				// Offline, the bot off, an older server: asked again at the next tick.
				this.deps.log(`intel triage: no job read (${message(err)})`);
				return;
			}
			if (!job) return;
			let outcome: { result: string } | { failed: true };
			try {
				outcome = { result: await this.check(job) };
				this.deps.log(`intel triage: job ${job.jobId} checked`);
			} catch (err) {
				outcome = { failed: true };
				this.deps.log(`intel triage: job ${job.jobId} failed (${message(err)})`);
			}
			try {
				await api.post(job.jobId, outcome);
			} catch (err) {
				this.deps.log(`intel triage: job ${job.jobId} not posted (${message(err)})`);
			}
		} finally {
			this.busy = false;
		}
	}

	/** One check: a read-only turn of the first AI signed in, within the deadline and the lease. */
	async check(job: TriageJob): Promise<string> {
		const picked = await this.pickRunner();
		if (!picked) throw new Error("no AI that can check is signed in on this machine");
		const { runner, access } = picked;
		const tools = readOnlyExposedNames(INTEL_TRIAGE_READ_ONLY_TOOLS);
		const leaseLeft = job.leaseMs > 0 ? job.leaseMs - POST_MARGIN_MS : TRIAGE_DEADLINE_MS;
		const deadline = new RunDeadline(this.now, Math.max(0, Math.min(TRIAGE_DEADLINE_MS, leaseLeft)));
		const names = this.deps.dependencyNames();
		const files = this.deps.files();
		const readable = files.dirs.length > 0;
		const outcome = await runReadOnlyTurn(
			{
				claude: runner.access,
				issueTicket: (label) => this.deps.issueTicket(label),
				runTurn: runner.runTurn,
				scratchDir: join(this.deps.dataDir, "intel-triage"),
				now: this.now,
			},
			access,
			{
				label: `intel triage ${job.jobId}`,
				model: runner.model("standard"),
				prompt: (t) => triagePrompt(job, t, names, readable ? files.dirs : []),
				schema: triageAnswer,
				tools,
				...(readable ? { files } : {}),
			},
			deadline,
		);
		return outcome.value.report;
	}

	private async pickRunner(): Promise<{ runner: ReadOnlyRunner; access: ClaudeAccess } | undefined> {
		for (const runner of this.deps.runners()) {
			const access = await runner.access().catch(() => undefined);
			if (access) return { runner, access };
		}
		return undefined;
	}
}

function message(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
