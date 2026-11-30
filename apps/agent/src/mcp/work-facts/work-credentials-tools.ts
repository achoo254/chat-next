// The work credentials folder from tunelo's MCP, so an AI (or a skill) can set
// it up for the owner: the same as `tunelo work-credentials show|check|set`.
// Setting it is a write (an approval card in a session tunelo opened, the
// local writes switch elsewhere); the status reads it and checks each
// source, naming only whether it is usable, never a value. These tools run in
// the service, so a copy of tunelo reads the folder (work-credentials-status.ts).
import { z } from "zod";
import type { ToolRegistrar } from "../groups.ts";
import { attempt } from "../mcp-result.ts";
import { type WorkCredentialsStatus, statusInChild } from "./work-credentials-status.ts";
import { WORK_FACTS_MANIFEST, setWorkCredentialsFolder } from "./work-credentials-setting.ts";

export const WORK_CREDENTIALS_TOOLS = ["work_credentials_status", "set_work_credentials_folder"] as const;

export function registerWorkCredentialsTools(tools: ToolRegistrar, configDir: string, status: (configDir: string) => Promise<WorkCredentialsStatus> = statusInChild): void {
	tools.registerTool(
		"work_credentials_status",
		{
			title: "Work credentials status",
			description: `The work credentials folder of this machine (used by the chat reply assistant for read-only work facts), whether its ${WORK_FACTS_MANIFEST} is valid and which declared sources are usable. Never shows a secret value.`,
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		() => attempt(() => status(configDir)),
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
				return status(configDir);
			}),
	);
}
