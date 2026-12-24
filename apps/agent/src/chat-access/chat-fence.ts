// The system fence of a Chat conversation's session that never asks («Không hỏi») on macOS: its claude runs under
// sandbox-exec with the folders that hold credentials and the folders the owner closed denied to every process it starts,
// so a command cannot read them through a program it runs (python, a script), which the path check of session-gate.ts
// cannot see. The rest of the machine stays open: «Không hỏi» goes only with the whole machine.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SANDBOX_EXEC } from "../safety/mac-sandbox.ts";
import type { AiFences } from "../safety/mac-folders.ts";
import { SECRET_VOLUMES } from "../safety/sensitive-paths.ts";

/** Folders of the home that hold credentials of other programs. Claude's own (~/.claude, the keychain) stay open: it needs them to run. */
const SECRET_DIRS = [
  [".ssh"],
  [".aws"],
  [".gnupg"],
  [".kube"],
  [".docker"],
  [".codex"],
  [".config", "gh"],
  [".tunelo"],
  ["Library", "Mobile Documents", "com~apple~CloudDocs", "ENV production"],
  ["iCloudDrive", "ENV production"],
];

export interface ChatFenceInput {
  home: string;
  /** tunelo's own config (machine key, sign-ins): closed too, except `open`. */
  configDir: string;
  /** Folders the owner closed for chats. */
  blocked: readonly string[];
  /** Folders of tunelo's own the session works in (the chats' session folders). */
  open: readonly string[];
}

export function chatFence(input: ChatFenceInput): AiFences {
  return {
    deny: [...SECRET_DIRS.map((parts) => join(input.home, ...parts)), ...SECRET_VOLUMES, input.configDir, ...input.blocked],
    allow: [...input.open],
  };
}

/** Whether this machine can fence a chat's session in: macOS with sandbox-exec. */
export function chatSandboxAvailable(platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = existsSync): boolean {
  return platform === "darwin" && exists(SANDBOX_EXEC);
}
