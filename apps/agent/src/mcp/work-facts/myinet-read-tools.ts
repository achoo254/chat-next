// The KPI portal of the manifest (`myinet`): no stable read-only GET API of it
// is known, and none is probed with real session cookies, so its tool only
// says the portal is not connected. The analysis then names the portal among
// the missing sources instead of guessing a KPI. The cookies stay unread
// beyond `check`, which tells whether they are present.
import type { ToolRegistrar } from "../groups.ts";
import { failure } from "../mcp-result.ts";

export const MYINET_TOOLS = ["myinet_kpi"] as const;

/** What the tool answers, worded for the analysis's facts and its missing sources. */
export function notConnected(label: string): string {
	return `chưa nối ${label}: tunelo has no read-only connection to this portal yet; leave its KPI and OKR out and name it as a missing source.`;
}

export function registerMyinetTools(tools: ToolRegistrar, label: string): void {
	tools.registerTool(
		"myinet_kpi",
		{
			title: `KPI and OKR (${label})`,
			description: `The owner's KPI and OKR on ${label}. Not connected yet: it answers that, so name the portal as a missing source.`,
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async () => failure(new Error(notConnected(label))),
	);
}
