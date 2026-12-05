/**
 * The AI memory of this machine's tools, kept in step with the memory on
 * Chat (ADR 0040). Every 10 minutes, one round at a time: harvest what the
 * tools wrote on their own (harvester.ts), render their memory files from the
 * whole memory (render.ts), and, after a harvest that sent something (at most
 * hourly) and once a day, ask for the lease and let the machine's AI tidy the
 * memory while it holds it (consolidate.ts), within 20 destructive changes a
 * round and 60 a day. Each stage is reported with kb_memory_sync_report
 * (counts and a short code, never memory text). It runs while the Knowledge
 * Base tools are served here and someone is signed in to Chat.
 *
 * What the machine keeps between rounds (`<data>/memory-sync/state.json`,
 * owner-only): when it last tidied and the day's destructive changes, the
 * Antigravity items harvested (by content hash), the titles of the topics it
 * rendered (an edited rendering of a topic gone still names it).
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { writePrivateFile } from "@tunelo/client";
import { type ConsolidateAsk, consolidate } from "./consolidate.ts";
import { harvest } from "./harvester.ts";
import { CallFailed, type KbMemoryCall, readAllTopics, reportSync, type SyncReport, SyncStopped, type SyncTopic } from "./kb-memory-client.ts";
import { errorCode } from "./memory-files.ts";
import { antigravityEntries, claudeEntries, claudeProjects, codexEntries, type GitRemote, gitOrigin } from "./memory-sources.ts";
import { renderClaudeProject, renderOtherTools, topicsForMachine } from "./render.ts";

export const MEMORY_SYNC_POLL_MS = 10 * 60_000;
const TIDY_MIN_GAP_MS = 60 * 60_000;
const TIDY_EVERY_MS = 24 * 60 * 60_000;
const DESTRUCTIVE_PER_ROUND = 20;
const DESTRUCTIVE_PER_DAY = 60;
const GIT_CACHE_MS = 60 * 60_000;
/** How long stop() waits for a round to end. */
const STOP_WAIT_MS = 10_000;

type Tool = "claude" | "codex" | "antigravity";

export interface MemorySyncDeps {
	enabled: () => boolean;
	consolidateOn: () => boolean;
	machine: () => string;
	/** Who is signed in to Chat on the machine; "" for nobody. */
	account: () => string;
	call: KbMemoryCall;
	/** The machine's AI for the tidy-up; undefined while none is signed in. */
	ai: () => Promise<{ ask: ConsolidateAsk } | undefined>;
	dataDir: string;
	claudeHome: string;
	home?: string;
	git?: GitRemote;
	now?: () => number;
	/** MEMORY_SYNC_POLL_MS when unset; 0 turns the timer off (tests). */
	pollMs?: number;
	log: (line: string) => void;
}

interface SyncState {
	lastTidy: number;
	/** The day (Asia/Saigon) `destructive` counts. */
	day: string;
	destructive: number;
	harvested: Record<string, string>;
	titles: Record<string, string>;
}

const dayOf = (at: number): string => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Saigon" }).format(at);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): Record<string, string> => (isRecord(v) ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string")) : {});

export class MemorySync {
	private timer: ReturnType<typeof setInterval> | undefined;
	private first: ReturnType<typeof setTimeout> | undefined;
	private running: Promise<void> | undefined;
	private stopper = new AbortController();
	private readonly now: () => number;
	private readonly home: string;
	private readonly git: GitRemote;
	private readonly stateFile: string;
	private state: SyncState;

	constructor(private readonly deps: MemorySyncDeps) {
		this.now = deps.now ?? Date.now;
		this.home = deps.home ?? homedir();
		const remotes = new Map<string, { at: number; remote: string | undefined }>();
		const git = deps.git ?? gitOrigin;
		// A round asks for every project folder's remote: answers are kept an hour.
		this.git = async (dir) => {
			const hit = remotes.get(dir);
			if (hit && this.now() - hit.at < GIT_CACHE_MS) return hit.remote;
			const remote = await git(dir);
			remotes.set(dir, { at: this.now(), remote });
			return remote;
		};
		this.stateFile = join(deps.dataDir, "memory-sync", "state.json");
		this.state = this.load();
	}

	private load(): SyncState {
		let raw: unknown;
		try {
			raw = JSON.parse(readFileSync(this.stateFile, "utf8"));
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log(`memory sync: state not read (${errorCode(err)})`);
		}
		const s = isRecord(raw) ? raw : {};
		const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
		return { lastTidy: num(s.lastTidy), day: typeof s.day === "string" ? s.day : "", destructive: num(s.destructive), harvested: strings(s.harvested), titles: strings(s.titles) };
	}

	private save(): void {
		try {
			mkdirSync(dirname(this.stateFile), { recursive: true, mode: 0o700 });
			writePrivateFile(this.stateFile, `${JSON.stringify(this.state)}\n`);
		} catch (err) {
			this.deps.log(`memory sync: state not saved (${errorCode(err)})`);
		}
	}

	start(): void {
		const every = this.deps.pollMs ?? MEMORY_SYNC_POLL_MS;
		if (this.timer || every <= 0) return;
		this.stopper = new AbortController();
		this.timer = setInterval(() => void this.tick(), every);
		this.timer.unref?.();
		// The first round soon after start, not 10 minutes later.
		this.first = setTimeout(() => void this.tick(), 30_000);
		this.first.unref?.();
	}

	/** Stops the timer and the AI's question, and waits a while for the round to end. */
	async stop(): Promise<void> {
		clearInterval(this.timer);
		clearTimeout(this.first);
		this.timer = undefined;
		this.first = undefined;
		this.stopper.abort();
		const round = this.running;
		if (round) await Promise.race([round, new Promise((resolve) => setTimeout(resolve, STOP_WAIT_MS).unref?.())]);
	}

	/** One round; rounds never overlap. Public for the timer and tests. */
	tick(): Promise<void> {
		this.running ??= this.round()
			.catch((err: unknown) => this.deps.log(`memory sync: ${errorCode(err)} ${(err as Error).message.slice(0, 80)}`))
			.finally(() => {
				this.running = undefined;
			});
		return this.running;
	}

	private tools(): Tool[] {
		const present: [Tool, string][] = [["claude", join(this.deps.claudeHome, "projects")], ["codex", join(this.home, ".codex")], ["antigravity", join(this.home, ".gemini")]];
		return present.filter(([, dir]) => existsSync(dir)).map(([tool]) => tool);
	}

	private async round(): Promise<void> {
		const { deps } = this;
		if (!deps.enabled() || deps.account() === "") return;
		const machine = deps.machine();
		const tools = this.tools();
		const report = (stage: SyncReport["stage"], extra: Partial<SyncReport> = {}) => reportSync(deps.call, { machine, tools, stage, ...extra });
		let stage: SyncReport["stage"] = "harvest";
		try {
			let topics = await readAllTopics(deps.call);
			const projects = await claudeProjects(deps.claudeHome, this.home, this.git);
			const entries = [
				...claudeEntries(projects, topics, (id) => this.state.titles[id]),
				...(await codexEntries(this.home, this.git)),
				...(await antigravityEntries(this.home, this.git, (path, hash) => this.state.harvested[path] === hash)),
			];
			const h = await harvest(entries, topics, { call: deps.call, dataDir: deps.dataDir, now: this.now, log: deps.log, markHarvested: (path, hash) => void (this.state.harvested[path] = hash) });
			if (h.skippedIncident + h.skippedSecret + h.refused > 0) deps.log(`memory sync: kept on the machine skipped_incident=${h.skippedIncident} skipped_secret=${h.skippedSecret} refused=${h.refused}`);
			this.save();
			await report("harvest", { count: h.sent });

			stage = "render";
			if (h.sent > 0 || h.moved > 0) topics = await readAllTopics(deps.call);
			const mine = topicsForMachine(topics, machine);
			const results = [...projects.map((p) => renderClaudeProject(p, mine)), renderOtherTools(deps.dataDir, this.home, mine)];
			const written = new Set(results.flatMap((r) => [...r.written]));
			const errors = results.flatMap((r) => r.errors);
			if (errors.length > 0) deps.log(`memory sync: ${errors.length} memory files not written (${[...new Set(errors)].join(", ")})`);
			for (const t of mine) this.state.titles[t.id] = t.title;
			this.save();
			const known = errors.find((e) => e === "block_broken" || e === "target_in_repo");
			await report("render", { count: written.size, ...(errors.length > 0 ? { error: known ?? "write_failed" } : {}) });

			stage = "consolidate";
			const since = this.now() - this.state.lastTidy;
			if (deps.consolidateOn() && (since >= TIDY_EVERY_MS || (h.sent > 0 && since >= TIDY_MIN_GAP_MS))) await this.tidy(report, topics);
		} catch (err) {
			if (this.stopper.signal.aborted) return;
			const code = err instanceof SyncStopped ? err.code : `${stage}_failed`;
			// A CallFailed says only the tool and the server's code, never memory text; other errors say their kind.
			const why = err instanceof CallFailed ? `: ${err.message}` : err instanceof Error ? `: ${err.name}${"code" in err ? ` ${String(err.code)}` : ""}` : "";
			deps.log(`memory sync: the ${stage} stopped (${code}${why})`);
			if (!(err instanceof SyncStopped && err.code === "old_server")) await report(stage, { error: code }).catch(() => undefined);
		}
	}

	private async tidy(report: (stage: SyncReport["stage"], extra?: Partial<SyncReport>) => Promise<{ lease: boolean }>, topics: readonly SyncTopic[]): Promise<void> {
		const renew = async () => (await report("seen", { want_lease: true })).lease;
		if (!(await renew())) return;
		const today = dayOf(this.now());
		if (this.state.day !== today) Object.assign(this.state, { day: today, destructive: 0 });
		this.state.lastTidy = this.now();
		this.save();
		const ai = await this.deps.ai();
		if (!ai) {
			await report("consolidate", { error: "no_ai" });
			return;
		}
		const budget = Math.max(0, Math.min(DESTRUCTIVE_PER_ROUND, DESTRUCTIVE_PER_DAY - this.state.destructive));
		const r = await consolidate(topics, ai.ask, this.deps.call, this.deps.log, { budget, renew, signal: this.stopper.signal });
		this.state.destructive += r.destructive;
		this.save();
		if (this.stopper.signal.aborted) return;
		const error = r.changed ? "memory_changed" : r.leaseLost ? "lease_lost" : r.failed > 0 && r.applied === 0 ? "ai_failed" : undefined;
		await report("consolidate", { count: r.applied, ...(error ? { error } : {}) });
	}
}
