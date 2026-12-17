// The Live Map stations a Claude Code tool call is drawn at, by the tool's
// name alone. B (the agent's privacy filter, live-map/station-map.ts) places a
// call here when its input does not decide it; A (the web) uses the same
// table to place again a call an older agent sent as CORE because that agent
// did not know the tool yet. A file write (memory or not) and a shell line
// (git, a test run, anything else) are decided by their input: those stay
// with the agent.

/** The stations the machine sends, `CORE` first. */
export const OBSERVATORY_STATIONS = ["CORE", "USER", "ORCHESTRATOR", "FILES", "MEMORY", "SKILLS", "MCP", "EXTERNAL", "SANDBOX", "TESTING", "GIT"] as const;

export type ObservatoryStation = (typeof OBSERVATORY_STATIONS)[number];

const BY_NAME: ReadonlyMap<string, ObservatoryStation> = new Map(
  (
    [
      // Reading the code: files, notebooks, the language server.
      ["FILES", ["Read", "NotebookRead", "Grep", "Glob", "LS", "LSP"]],
      // Asking the person, or telling them something.
      ["USER", ["AskUserQuestion", "PushNotification"]],
      // Subagents, their messages and tasks, plans, workflows and scheduled runs.
      [
        "ORCHESTRATOR",
        ["Task", "Agent", "TodoWrite", "EnterPlanMode", "ExitPlanMode", "SendMessage", "ListAgents", "TaskCreate", "TaskGet", "TaskUpdate", "TaskList", "TaskStop", "Workflow", "ScheduleWakeup", "CronCreate", "CronDelete", "CronList", "RemoteTrigger"],
      ],
      // Following what a background shell or task prints.
      ["SANDBOX", ["TaskOutput", "Monitor"]],
      ["GIT", ["EnterWorktree", "ExitWorktree"]],
      // `mcp_tool`: an MCP call as Claude Code's OpenTelemetry names it when it leaves the tool's name out.
      ["MCP", ["ListMcpResourcesTool", "ReadMcpResourceTool", "mcp_tool"]],
      ["EXTERNAL", ["WebFetch", "WebSearch"]],
      ["SKILLS", ["Skill"]],
    ] as const
  ).flatMap(([station, names]) => names.map((name) => [name, station] as const)),
);

/** The station of a tool by its name: an `mcp__…` tool is MCP; null for a tool the table does not name. */
export function stationOfToolName(toolName: string): ObservatoryStation | null {
  if (toolName.startsWith("mcp__")) return "MCP";
  return BY_NAME.get(toolName) ?? null;
}

const KNOWN: ReadonlySet<string> = new Set(OBSERVATORY_STATIONS);

export function isObservatoryStation(v: string | undefined): v is ObservatoryStation {
  return v !== undefined && KNOWN.has(v);
}
