// Stand-ins for what macOS lets tunelo into (MacFolders), on any system.
import { sep } from "node:path";
import { MacFolderRefused } from "../../src/safety/mac-folders.ts";
import type { FolderGate } from "../../src/mcp/work-facts/work-folder-access.ts";

/** Nothing is protected. */
export const OPEN_GATE: FolderGate = { applies: false, assert: () => undefined };

/** `folder` is protected and not granted; `checked` gets every path asked about. */
export function gateClosing(folder: string, checked: string[] = []): FolderGate {
	return {
		applies: true,
		assert: (path) => {
			checked.push(path);
			if (path === folder || path.startsWith(folder + sep)) throw new MacFolderRefused(folder, "not-asked");
		},
	};
}
