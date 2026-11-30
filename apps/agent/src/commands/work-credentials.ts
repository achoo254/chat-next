// `tunelo work-credentials set <folder> | show | check`: the folder holding
// the reply assistant's source manifest (work-facts.json) and the env files
// with its secrets (mcp/work-facts/). The command writes the setting itself;
// the running service sees the change and checks the folder again. `check`
// names each declared source as usable or not, never a value. Every change
// goes to the consent log. A folder macOS protects is not touched until the
// owner let tunelo in. The service runs the hidden `work-credentials-status`
// to check the folder in a process it can kill.
import { join } from "node:path";
import type { Command } from "commander";
import { configDir } from "../config.ts";
import { STATUS_COMMAND, workCredentialsStatus } from "../mcp/work-facts/work-credentials-status.ts";
import { readWorkCredentialsFolder, setWorkCredentialsFolder } from "../mcp/work-facts/work-credentials-setting.ts";
import { AuditLog } from "../safety/audit-log.ts";

type Exits = <A extends unknown[]>(run: (...args: A) => Promise<number>) => (...args: A) => Promise<void>;

/** What `show` prints. */
export function describeFolder(folder: string): string {
	return folder === "" ? "Work credentials folder: not set. Set it with `tunelo work-credentials set <folder>`." : `Work credentials folder: ${folder}`;
}

/** Runs one action against the config folder `dir`, printing with `print`; returns the exit code. */
export async function runWorkCredentials(action: string, folder: string | undefined, dir: string, print: (line: string) => void): Promise<number> {
	switch (action) {
		case "show":
			print(describeFolder(readWorkCredentialsFolder(dir)));
			return 0;
		case "set": {
			if (folder === undefined) throw new Error("give the folder: `tunelo work-credentials set <folder>`");
			const now = await setWorkCredentialsFolder(dir, folder);
			new AuditLog(join(dir, "audit.jsonl")).write({ device: "local", action: "work_credentials", path: now, detail: now === "" ? "cleared" : "set" });
			print(describeFolder(now));
			return runWorkCredentials("check", undefined, dir, print);
		}
		case "check": {
			const status = await workCredentialsStatus(dir);
			print(describeFolder(status.folder));
			if (status.error !== "") print(`Problem: ${status.error}`);
			for (const s of status.sources) print(`  ${s.ok ? "OK     " : "missing"}  ${s.source}: ${s.detail}`);
			print(status.ready ? "Ready: this machine can run reply analyses." : "Not ready: no usable source (GitLab, a OneDash server or a local clone).");
			return status.ready ? 0 : 1;
		}
		default:
			throw new Error(`unknown action ${action}: use set, show or check`);
	}
}

/** Adds `tunelo work-credentials`, and the check the service runs. */
export function registerWorkCredentialsCommand(program: Command, exits: Exits): void {
	program
		.command("work-credentials <action> [folder]", { hidden: true })
		.description("the folder of the reply assistant's work credentials: set <folder> (\"\" clears it), show, check")
		.action(exits((action: string, folder: string | undefined) => runWorkCredentials(action.toLowerCase(), folder, configDir(), (line) => console.log(line))));
	program
		.command(STATUS_COMMAND, { hidden: true })
		.description("check the work credentials folder and print its status as JSON, never a value")
		.action(
			exits(async () => {
				const status = JSON.stringify(await workCredentialsStatus(configDir()));
				// Written out before the process ends, whatever the pipe's size.
				await new Promise<void>((written) => process.stdout.write(`${status}\n`, () => written()));
				return 0;
			}),
		);
}
