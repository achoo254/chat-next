/**
 * The weekly Knowledge Base curator: once every seven days on each machine
 * (kb-curate-state.json in tunelo's data folder), the machine reads the
 * owner's documents (kb_capture_list), its Claude proposes merges, branch
 * renames and empty documents to trash (kb-curator-plan.ts), and the plan is
 * applied within a cap of changes: a merge is a new AI version of the kept
 * document (kb_capture_update) and the others go to the trash with a link to
 * it (kb_capture_trash), so every change can be undone (versions, trash). It
 * also has Advisor weigh the level of documents with none yet or only a
 * fallback one (kb-classify.ts, kb_capture_classify), at most 30 a pass.
 *
 * Every write's op_id is the ISO week, the action and the document, so two
 * machines curating the same week apply each change once. `tunelo kb-curate
 * --dry-run` prints the plan without writing anything. Off with
 * `kbDistill: false` or `kbCurate: false` in the machine's config.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isoWeek } from "../arch-intel/arch-notes.ts";
import { type Classification, type CurrentLevel, classificationArgs, currentLevelOf } from "./kb-classify.ts";
import { type CuratorPlan, EMPTY_PLAN, candidateGroups, curatePrompt, mergePrompt, parsePlan, renderPlan, toClassify } from "./kb-curator-plan.ts";
import { type KbCall, type KbCallResult, type KbDocRow, docRows, documentText, isOldServer, isPaused, jsonOf, textOf } from "./kb-tools.ts";
import { type Crystal, branchesOf, topBranch } from "./kb-topics.ts";
import { type MachineNames, cleanDraft, jsonIn, stillPrivate } from "./session-distill.ts";

const HOUR_MS = 3_600_000;
export const CURATE_EVERY_MS = 7 * 24 * HOUR_MS;
/** An older Chat without the tools: looked at again a day later. */
const CURATE_RETRY_MS = 24 * HOUR_MS;
/** No Claude signed in: looked at again a few hours later, not every check. */
const NO_CLAUDE_RETRY_MS = 6 * HOUR_MS;
const CURATE_CHECK_MS = HOUR_MS;
export const CURATE_FIRST_LOOK_MS = 15 * 60_000;
/** Pages of kb_capture_list read at most (100 documents each). */
const LIST_PAGES_MAX = 30;
const LIST_PAGE = 100;
export const CURATE_STATE_FILE = "kb-curate-state.json";

export type Ask = (prompt: string, signal?: AbortSignal) => Promise<string>;

export interface KbCuratorDeps {
	/** The machine serves the Knowledge Base tools and the local switches are on. */
	enabled: () => boolean;
	dataDir: string;
	call: KbCall;
	/** The machine's Claude and the model it writes with; undefined when it cannot be used now. */
	ai: () => Promise<{ ask: Ask; model: string } | undefined>;
	classify: (note: { title: string; markdown: string }, current?: CurrentLevel) => Promise<Classification>;
	names: MachineNames;
	log: (line: string) => void;
	now?: () => number;
	/** How often it checks whether a pass is due; tests set 0 for none. */
	checkMs?: number;
}

export interface CurateReport {
	week: string;
	dryRun: boolean;
	/** What was planned (and, when not a dry run, applied unless a line says otherwise). */
	lines: string[];
	changes: number;
	classified: number;
}

type State = { lastRunAt: number; nextAt: number };

/** A manual run's progress, as the CLI asks for it. */
export type ManualRun = { running: true } | { running: false; report?: CurateReport | undefined; error?: string | undefined };

export class KbCurator {
	private timer: ReturnType<typeof setInterval> | undefined;
	private firstLook: ReturnType<typeof setTimeout> | undefined;
	private running = false;
	private manual: ManualRun = { running: false };
	private readonly stopper = new AbortController();
	private readonly statePath: string;
	private readonly now: () => number;

	constructor(private readonly deps: KbCuratorDeps) {
		this.statePath = join(deps.dataDir, CURATE_STATE_FILE);
		this.now = deps.now ?? Date.now;
	}

	start(): void {
		const every = this.deps.checkMs ?? CURATE_CHECK_MS;
		if (this.timer || every <= 0) return;
		this.timer = setInterval(() => void this.tick(), every);
		this.timer.unref?.();
		this.firstLook = setTimeout(() => void this.tick(), Math.min(every, CURATE_FIRST_LOOK_MS));
		this.firstLook.unref?.();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		if (this.firstLook) clearTimeout(this.firstLook);
		this.timer = undefined;
		this.firstLook = undefined;
		this.stopper.abort();
	}

	/** The weekly pass when it is due; undefined when nothing ran. */
	async tick(): Promise<CurateReport | undefined> {
		if (!this.deps.enabled() || this.now() < this.load().nextAt) return undefined;
		const report = await this.run(false).catch((err: unknown) => {
			this.deps.log(`kb curate: the pass failed (${err instanceof Error ? err.message.slice(0, 200) : "failed"})`);
			return undefined;
		});
		return report;
	}

	/** Starts a pass now for the CLI (a dry run or a real one); its outcome is read with manualRun(). */
	startManual(dryRun: boolean): ManualRun {
		if (this.running || this.manual.running) throw new Error("a curator pass is already running");
		if (!this.deps.enabled()) throw new Error("the curator is off on this machine (kbDistill or kbCurate is false, or the Knowledge Base tools are not served)");
		this.manual = { running: true };
		void this.run(dryRun).then(
			(report) => {
				this.manual = { running: false, report };
			},
			(err: unknown) => {
				this.manual = { running: false, error: err instanceof Error ? err.message.slice(0, 300) : "failed" };
			},
		);
		return this.manual;
	}

	manualRun(): ManualRun {
		return this.manual;
	}

	/** One pass: plans, then applies unless `dryRun` (which calls no write tool and keeps no state). */
	async run(dryRun: boolean): Promise<CurateReport> {
		if (this.running) throw new Error("a curator pass is already running");
		this.running = true;
		try {
			return await this.pass(dryRun);
		} finally {
			this.running = false;
		}
	}

	private async pass(dryRun: boolean): Promise<CurateReport> {
		const now = this.now();
		const week = isoWeek(now);
		const report: CurateReport = { week, dryRun, lines: [], changes: 0, classified: 0 };
		const docs = await this.listAll();
		if (docs === undefined) {
			report.lines.push("Chat chưa có công cụ dọn Knowledge (máy chủ cũ hơn tunelo): để lần sau");
			if (!dryRun) this.saveState({ lastRunAt: this.load().lastRunAt, nextAt: now + CURATE_RETRY_MS });
			return report;
		}
		const ai = await this.deps.ai();
		if (ai === undefined) {
			report.lines.push("Claude của máy chưa dùng được: để lần sau");
			if (!dryRun) this.saveState({ lastRunAt: this.load().lastRunAt, nextAt: now + NO_CLAUDE_RETRY_MS });
			return report;
		}
		const branches = branchesOf(docs.map((d) => d.tags));
		let plan: CuratorPlan = EMPTY_PLAN;
		const groups = candidateGroups(docs);
		if (groups.some((g) => g.docs.length > 0)) {
			const parsed = parsePlan(await ai.ask(curatePrompt(groups, branches), this.stopper.signal), docs, branches);
			if (parsed === undefined) report.lines.push("Claude không trả kế hoạch dùng được: chỉ cân mức");
			plan = parsed ?? EMPTY_PLAN;
		}
		const touched = new Set([...plan.merges.flatMap((m) => m.drop), ...plan.trash.map((t) => t.id)]);
		const weigh = toClassify(docs, touched);
		report.lines.push(...renderPlan(plan, docs, weigh));
		if (dryRun) return report;

		const op = (action: string, id: string) => `curate:${week}:${action}:${id}`.slice(0, 120);
		const titles = new Map(docs.map((d) => [d.id, d.title]));
		const outcome = await this.apply(plan, ai, op, titles, report);
		if (outcome !== "paused") await this.classifyAll(weigh, op, report);
		this.saveState({ lastRunAt: now, nextAt: now + CURATE_EVERY_MS });
		this.deps.log(`kb curate: ${week}: ${report.changes} changes, ${report.classified} levels weighed`);
		return report;
	}

	/** Every document of the owner kb_capture_list gives; undefined on an older Chat. */
	private async listAll(): Promise<KbDocRow[] | undefined> {
		const docs: KbDocRow[] = [];
		let offset = 0;
		for (let page = 0; page < LIST_PAGES_MAX; page++) {
			const r = await this.deps.call("capture_list", { offset, limit: LIST_PAGE });
			if (isOldServer(r) && page === 0) return undefined;
			const answer = jsonOf(r);
			if (answer === undefined) throw new Error(`kb_capture_list failed (${textOf(r).slice(0, 160)})`);
			docs.push(...docRows(answer.documents));
			const next = answer.next_offset;
			if (typeof next !== "number" || !Number.isInteger(next) || next <= offset) break;
			offset = next;
		}
		return docs;
	}

	/** Applies the plan in order; "paused" when Chat takes no capture for now. */
	private async apply(
		plan: CuratorPlan,
		ai: { ask: Ask; model: string },
		op: (action: string, id: string) => string,
		titles: ReadonlyMap<string, string>,
		report: CurateReport,
	): Promise<"done" | "paused"> {
		const { call } = this.deps;
		const wrote = (r: KbCallResult, what: string): boolean | "paused" => {
			if (isPaused(r)) return "paused";
			if (r.isError) report.lines.push(`không làm được ${what}: ${textOf(r).slice(0, 160)}`);
			else report.changes++;
			return !r.isError;
		};
		for (const m of plan.merges) {
			const keepText = await documentText(call, m.keep);
			const others: { title: string; markdown: string }[] = [];
			for (const id of m.drop) {
				const markdown = await documentText(call, id);
				if (markdown !== undefined) others.push({ title: titles.get(id) ?? id, markdown });
			}
			if (keepText === undefined || others.length !== m.drop.length) {
				report.lines.push(`bỏ qua gộp vào ${m.keep}: không đọc được bài`);
				continue;
			}
			const merged = jsonIn(await ai.ask(mergePrompt({ title: m.title, markdown: keepText }, others), this.stopper.signal));
			const markdown = typeof merged?.markdown === "string" ? cleanDraft(merged.markdown, this.deps.names).trim() : "";
			if (markdown === "" || stillPrivate(`${m.title}\n${markdown}`)) {
				report.lines.push(`bỏ qua gộp vào ${m.keep}: bài gộp không dùng được`);
				continue;
			}
			const updated = wrote(
				await call("capture_update", { id: m.keep, op_id: op("merge", m.keep), title: m.title, markdown, ...(m.tags.length > 0 ? { tags: m.tags } : {}), ai_model: ai.model }),
				`gộp vào ${m.keep}`,
			);
			if (updated === "paused") return "paused";
			if (!updated) continue;
			for (const id of m.drop) {
				if (wrote(await call("capture_trash", { id, op_id: op("trash", id), reason: "merged", kept_id: m.keep }), `bỏ ${id}`) === "paused") return "paused";
			}
		}
		for (const r of plan.retags) {
			const done = wrote(await call("capture_update", { id: r.id, op_id: op("retag", r.id), tags: r.tags, ai_model: ai.model }), `đổi chủ đề ${r.id}`);
			if (done === "paused") return "paused";
			if (done === true) await this.topicArt(r.tags[0], r.crystal);
		}
		for (const t of plan.trash) {
			if (wrote(await call("capture_trash", { id: t.id, op_id: op("trash", t.id), reason: t.reason }), `bỏ ${t.id}`) === "paused") return "paused";
		}
		return "done";
	}

	/** Advisor weighs each document's level; one the owner set meanwhile is left as it is (applied: false). */
	private async classifyAll(docs: readonly KbDocRow[], op: (action: string, id: string) => string, report: CurateReport): Promise<void> {
		for (const d of docs) {
			if (this.stopper.signal.aborted) return;
			const markdown = await documentText(this.deps.call, d.id);
			if (markdown === undefined) continue;
			const c = await this.deps.classify({ title: d.title, markdown }, currentLevelOf(d));
			// The verdict is in the op_id: a fallback written by one machine does not hold back another's real weighing that week.
			const r = await this.deps.call("capture_classify", { id: d.id, op_id: op(`classify-${c.meta.verdict}`, d.id), ...classificationArgs(c) });
			if (isPaused(r)) return;
			if (r.isError) report.lines.push(`không đặt được mức của ${d.id}: ${textOf(r).slice(0, 120)}`);
			else report.classified++;
		}
	}

	private async topicArt(tag: string | undefined, crystal: Crystal | undefined): Promise<void> {
		const branch = topBranch(tag ?? "");
		if (crystal === undefined || branch === "") return;
		const r = await this.deps.call("capture_topic_art", { branch, crystal });
		if (r.isError && !isOldServer(r)) this.deps.log(`kb curate: the crystal of a branch was not set (${textOf(r).slice(0, 120)})`);
	}

	private load(): State {
		try {
			if (existsSync(this.statePath)) {
				const v = JSON.parse(readFileSync(this.statePath, "utf8")) as Partial<State>;
				const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? x : 0);
				return { lastRunAt: num(v.lastRunAt), nextAt: num(v.nextAt) };
			}
		} catch {
			// A broken state file is "never ran": at worst a pass runs again, and its op_ids keep each change once.
		}
		return { lastRunAt: 0, nextAt: 0 };
	}

	private saveState(state: State): void {
		try {
			const tmp = `${this.statePath}.tmp`;
			writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
			renameSync(tmp, this.statePath);
		} catch (err) {
			this.deps.log(`kb curate: ${CURATE_STATE_FILE} not written (${(err as Error).message})`);
		}
	}
}
