/**
 * Runs the programs the AI kit's checks and publishing need (claude, git,
 * gh, bash, python3, node): never through a shell, never asking anything, no
 * window on Windows, within a bounded time and output. A missing program is
 * told apart from one that failed, so a check can say it could not run.
 */
import { execFile } from "node:child_process";
import { scrubGitOutput } from "../advisor/scrub-git-output.ts";

export interface RunResult {
	/** The exit code; null when the program is missing, was killed or took too long. */
	code: number | null;
	stdout: string;
	stderr: string;
	/** The program is not installed (ENOENT). */
	missing: boolean;
}

export interface RunOptions {
	cwd: string;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
}

export type KitRunner = (file: string, args: readonly string[], opts: RunOptions) => Promise<RunResult>;

const DEFAULT_TIMEOUT_MS = 60_000;
/** What the log keeps of a failed program's output, at most. */
const DETAIL_MAX_BYTES = 400;
const DETAIL_LINES = 4;

/**
 * The last lines a failed program printed (its errors, else its output) as one
 * log line: secrets, the home folder and controls hidden, a fixed size; "" when
 * it printed nothing.
 */
export function failureDetail(r: Pick<RunResult, "stdout" | "stderr">): string {
	const text = r.stderr.trim() !== "" ? r.stderr : r.stdout;
	const lines = scrubGitOutput(text, { maxBytes: 16 * 1024 })
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "");
	return scrubGitOutput(lines.slice(-DETAIL_LINES).join(" | "), { maxBytes: DETAIL_MAX_BYTES }).replaceAll("\n", " ");
}
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/** The runner of installed programs; tests inject their own or use this one with real git, bash and node. */
export const runProgram: KitRunner = (file, args, opts) =>
	new Promise((resolve) => {
		execFile(
			file,
			[...args],
			{ cwd: opts.cwd, env: opts.env ?? process.env, timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true, encoding: "utf8" },
			(err, stdout, stderr) => {
				if (!err) return resolve({ code: 0, stdout, stderr, missing: false });
				const e = err as NodeJS.ErrnoException & { code?: unknown };
				const missing = e.code === "ENOENT";
				resolve({ code: typeof e.code === "number" ? e.code : null, stdout: stdout ?? "", stderr: stderr ?? "", missing });
			},
		);
	});
