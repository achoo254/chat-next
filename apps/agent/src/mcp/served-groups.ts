// The MCP tool groups this machine serves: the ones `mcpGroups` lists (all
// when unset), Hành Trình only while its access is not off
// (`tunelo config hanhtrinh`).
import { type AgentConfig, hanhtrinhAccessOf } from "../config.ts";
import { GROUP_NAMES, type GroupName } from "./groups.ts";

export function servedGroups(config: Pick<AgentConfig, "mcpGroups" | "hanhtrinhAccess">): GroupName[] {
	const listed: readonly GroupName[] = config.mcpGroups ?? GROUP_NAMES;
	// Intel hands news over from the machine itself: an AI gets none of the app's tools.
	const level = hanhtrinhAccessOf(config);
	const hanhtrinhOff = level === "off" || level === "intel";
	return listed.filter((group) => group !== "hanhtrinh" || !hanhtrinhOff);
}
