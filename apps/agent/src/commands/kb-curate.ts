// `tunelo kb-curate [--dry-run]`: runs the weekly Knowledge Base curator
// (kb/kb-curator.ts) now, in the running service, which holds the machine's
// sign-in to Chat. With --dry-run it only prints the plan (merges, new topic
// branches, empty documents, levels to weigh) and writes nothing. A pass takes
// minutes (the machine's Claude reads the documents), so the command starts
// it and asks the service how it goes until it ends.
import type { Command } from "commander";
import { z } from "zod";
import { configDir } from "../config.ts";
import { callControl } from "../control-socket.ts";
import type { CurateReport, KbCurator, ManualRun } from "../kb/kb-curator.ts";

type Exits = <A extends unknown[]>(run: (...args: A) => Promise<number>) => (...args: A) => Promise<void>;

const startInput = z.object({ dryRun: z.boolean() });

/** What these routes use of the machine (machine.ts). */
export type KbCurateMachine = { readonly kbCurator: KbCurator };
type KbCurateRoute = (target: { machine?: KbCurateMachine | undefined }, input: unknown) => unknown;

function curatorOf(target: { machine?: KbCurateMachine | undefined }): KbCurator {
	if (!target.machine) throw new Error("this tunelo runs tunnels only");
	return target.machine.kbCurator;
}

export const KB_CURATE_ROUTES: Readonly<Record<string, KbCurateRoute>> = {
	"POST /kb/curate": (t, input): ManualRun => curatorOf(t).startManual(startInput.parse(input).dryRun),
	"GET /kb/curate": (t): ManualRun => curatorOf(t).manualRun(),
};

const POLL_MS = 3_000;
/** A pass that has not ended after this long is left to the service; the command stops waiting. */
const WAIT_MAX_MS = 45 * 60_000;

const reportShape = z.object({
	week: z.string(),
	dryRun: z.boolean(),
	lines: z.array(z.string()),
	changes: z.number(),
	classified: z.number(),
}) satisfies z.ZodType<CurateReport>;
const runShape = z.union([
	z.object({ running: z.literal(true) }),
	z.object({ running: z.literal(false), report: reportShape.optional(), error: z.string().optional() }),
]);

export function reportText(report: CurateReport): string {
	const head = report.dryRun ? `Dọn Knowledge tuần ${report.week} (chạy khô, không ghi gì):` : `Dọn Knowledge tuần ${report.week}: ${report.changes} thay đổi, ${report.classified} bài được cân mức.`;
	return [head, ...report.lines.map((l) => `- ${l}`)].join("\n");
}

async function runCurate(opts: { dryRun?: boolean }): Promise<number> {
	const dir = configDir();
	runShape.parse(await callControl(dir, "POST", "/kb/curate", { dryRun: opts.dryRun === true }));
	process.stdout.write(opts.dryRun === true ? "Đang lập kế hoạch dọn (chạy khô)…\n" : "Đang dọn Knowledge…\n");
	const until = Date.now() + WAIT_MAX_MS;
	while (Date.now() < until) {
		await new Promise((r) => setTimeout(r, POLL_MS));
		const run = runShape.parse(await callControl(dir, "GET", "/kb/curate"));
		if (run.running) continue;
		if (run.error !== undefined) {
			process.stderr.write(`Lượt dọn lỗi: ${run.error}\n`);
			return 1;
		}
		if (run.report !== undefined) process.stdout.write(`${reportText(run.report)}\n`);
		return 0;
	}
	process.stderr.write("Lượt dọn vẫn đang chạy trong tunelo; xem kết quả trong nhật ký của tunelo.\n");
	return 1;
}

export function registerKbCurateCommand(program: Command, exits: Exits): void {
	program
		.command("kb-curate", { hidden: true })
		.description("run the weekly Knowledge Base curator now; --dry-run prints its plan and writes nothing")
		.option("--dry-run", "only print the plan")
		.action(exits((opts: { dryRun?: boolean }) => runCurate(opts)));
}
