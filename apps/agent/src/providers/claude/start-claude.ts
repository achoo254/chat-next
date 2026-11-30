// Starts the claude of a read-only turn, with its input and output piped.
import { type ChildProcess, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { TurnFailed } from "./turn-failure.ts";

export interface StartedClaude {
	child: ChildProcess;
	stdin: Writable;
	stdout: Readable;
}

/** Throws TurnFailed("claude-start") when it cannot start at once; a later failure is the child's "error" event. */
export function startClaude(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): StartedClaude {
	let child: ChildProcess;
	try {
		child = spawn(bin, args, { cwd, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
	} catch {
		throw new TurnFailed("claude-start");
	}
	// Out of file descriptors, the child has no pipes and its "error" event still comes: unheard, it would end the service.
	child.on("error", () => undefined);
	const { stdin, stdout } = child;
	if (!stdin || !stdout) throw new TurnFailed("claude-start");
	stdin.on("error", () => undefined);
	return { child, stdin, stdout };
}

/** Kills claude. A process it started may still hold its output open, so it is not read any more. */
export function killClaude({ child, stdout }: StartedClaude): void {
	child.kill("SIGKILL");
	stdout.destroy();
}
