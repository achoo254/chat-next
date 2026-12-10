// Whether MCP clients without a session ticket (`claude mcp add tunelo --
// tunelo mcp`, or any process of the user that reads control.json) may run
// write tools: `mcp-local-writes.json` in the config folder, off unless the
// user turns it on with `tunelo config mcp-local-writes on`. Writes of the
// claude sessions tunelo opens do not depend on it: they need the device's
// approval (write-approvals.ts). Like local-forward.json, the file is apart
// from config.json, read again whenever it changed on disk, and every change
// is a read-modify-write under a lock; anything unreadable counts as off.
import { OnOffSetting } from "../on-off-setting.ts";

export const LOCAL_WRITES_FILE = "mcp-local-writes.json";

export const LOCAL_WRITES_OFF =
	"Write tools are off for MCP clients outside the claude sessions tunelo opens (they only read). The owner of this machine can turn them on by running `tunelo config mcp-local-writes on` in a terminal; the AI client then approves every write itself.";

/** The MCP writes switch (`mcp-local-writes.json`). */
export class LocalWritesSetting extends OnOffSetting {
	constructor(dir: string) {
		super(dir, LOCAL_WRITES_FILE);
	}
}
