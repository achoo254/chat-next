// The work credentials folder from tunelo's MCP, so an AI (or a skill) can set
// it up for the owner: the same as `tunelo work-credentials show|check|set`.
// Setting it is a write (an approval card in a session tunelo opened, the
// local writes switch elsewhere); the status reads it and checks each
// source, naming only whether it is usable, never a value.
import { z } from "zod";
import type { ToolRegistrar } from "../groups.ts";
import { attempt } from "../mcp-result.ts";
import { loadWorkCredentials } from "./work-credentials.ts";
import { WORK_FACTS_MANIFEST, setWorkCredentialsFolder } from "./work-credentials-setting.ts";

export const WORK_CREDENTIALS_TOOLS = ["work_credentials_status", "set_work_credentials_folder"] as const;

/** The status as both the CLI and the tool report it: the folder, and each source usable or not. */
export async function workCredentialsStatus(configDir: string): Promise<{ folder: string; ready: boolean; error: string; sources: { source: string; ok: boolean; detail: string }[] }> {
	const creds = await loadWorkCredentials(configDir);
	return { folder: creds.folder, ready: creds.ready, error: creds.error, sources: creds.status };
}

export function registerWorkCredentialsTools(tools: ToolRegistrar, configDir: string): void {
	tools.registerTool(
		"work_credentials_status",
		{
			title: "Work credentials status",
			description: `The work credentials folder of this machine (used by the chat reply assistant for read-only work facts), whether its ${WORK_FACTS_MANIFEST} is valid and which declared sources are usable. Never shows a secret value.`,
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		() => attempt(() => workCredentialsStatus(configDir)),
	);
	tools.registerTool(
		"set_work_credentials_folder",
		{
			title: "Set the work credentials folder",
			description: `Sets the folder holding ${WORK_FACTS_MANIFEST} (sources: GitLab, OneDash MCP servers, the KPI portal, local clones) and the env files with their secrets; "" clears it. Answers the new status.`,
			inputSchema: z.object({ folder: z.string().max(1024).describe("Absolute path of an existing folder on this machine, or \"\" to clear") }),
			annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		(args) =>
			attempt(async () => {
				await setWorkCredentialsFolder(configDir, args.folder);
				return workCredentialsStatus(configDir);
			}),
	);
}
