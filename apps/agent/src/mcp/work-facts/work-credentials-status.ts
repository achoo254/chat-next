// The work credentials as tunelo reports them: the folder, whether the
// machine is ready, and each source usable or not; never a value. The service
// asks a new copy of tunelo (the hidden `work-credentials-status` command)
// instead of looking itself, as it does for the folders macOS protects: a
// prompt nobody answers, a cloud file not on this disk or a drive that hangs
// holds that copy, which is killed in time, never the service. The copy gets
// the config folder in its environment and prints only this status as JSON.
import { execFile } from "node:child_process";
import { z } from "zod";
import { type SourceStatus, loadWorkCredentials } from "./work-credentials.ts";
import { readWorkCredentialsFolder } from "./work-credentials-setting.ts";
import { selfCommand } from "../../service.ts";

export const STATUS_COMMAND = "work-credentials-status";
/** Longer than one check: its reads and its git calls, each with a bound of its own. */
export const STATUS_TIMEOUT_MS = 25_000;

export interface WorkCredentialsStatus {
	folder: string;
	ready: boolean;
	/** The problem that keeps every source out, and how to solve it; "" when there is none. */
	error: string;
	sources: SourceStatus[];
}

const statusSchema = z.object({
	folder: z.string(),
	ready: z.boolean(),
	error: z.string(),
	sources: z.array(z.object({ source: z.string(), ok: z.boolean(), detail: z.string() })),
});

/** The status read in this process: the CLI's, or the copy's the service waits for. */
export async function workCredentialsStatus(configDir: string): Promise<WorkCredentialsStatus> {
	const creds = await loadWorkCredentials(configDir);
	return { folder: creds.folder, ready: creds.ready, error: creds.error, sources: creds.status };
}

/** The status from a copy of tunelo killed after `timeoutMs`; never throws. `command` is the copy's whole argv. */
export function statusInChild(configDir: string, command: readonly string[] = selfCommand(STATUS_COMMAND), timeoutMs = STATUS_TIMEOUT_MS): Promise<WorkCredentialsStatus> {
	const folder = readWorkCredentialsFolder(configDir);
	const failed = (error: string): WorkCredentialsStatus => ({ folder, ready: false, error, sources: [] });
	// Nothing set, nothing to look at.
	if (folder === "") return workCredentialsStatus(configDir);
	const [exe, ...args] = command;
	if (!exe) return Promise.resolve(failed("the work credentials could not be checked"));
	return new Promise((done) => {
		const env = { ...process.env, TUNELO_HOME: configDir };
		execFile(exe, args, { env, timeout: timeoutMs, killSignal: "SIGKILL", windowsHide: true, maxBuffer: 256 * 1024 }, (err, stdout) => {
			if (err?.killed) return done(failed("the work credentials folder did not answer in time: a cloud file may not be on this disk yet, or a prompt or a drive may be waiting"));
			try {
				done(statusSchema.parse(JSON.parse(String(stdout))));
			} catch {
				done(failed("the work credentials could not be checked"));
			}
		});
	});
}
