// `ssh <machine>.tunelo` (ADR 0048): one `Include ~/.ssh/tunelo_config` line
// at the top of ~/.ssh/config (`tunelo ssh setup` adds it, `tunelo
// uninstall` takes it out, nothing else in that file is touched), and
// ~/.ssh/tunelo_config, which tunelo writes whole: one Host per other machine
// of the account, reached through `tunelo connect <id> 22` as ProxyCommand,
// logging in as the user that machine's tunelo runs as. The service rewrites
// it whenever the account's machines change, but only once the Include line
// is there: a person who never ran `tunelo ssh setup` gets no ssh files.
//
// Host names are the machine's name in lower case with every run of other
// characters turned into "-"; a name taken already gets "-2", "-3"…, in the
// order of the machines' ids so a name never moves to another machine.
// OpenSSH on Windows has no ControlMaster, so those lines are left out there.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SiblingMachine } from "../config.ts";

export const TUNELO_SSH_FILE = "tunelo_config";
export const INCLUDE_LINE = `Include ~/.ssh/${TUNELO_SSH_FILE}`;
const INCLUDE_RE = /^[ \t]*Include[ \t]+~\/\.ssh\/tunelo_config[ \t]*\r?$/m;

/** Each machine with the host name `ssh` reaches it by (without ".tunelo"). */
export function sshHostNames(list: readonly SiblingMachine[]): { machine: SiblingMachine; host: string }[] {
  const taken = new Set<string>();
  return [...list]
    .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0))
    .map((machine) => {
      const base =
        machine.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "") || `machine-${machine.id}`;
      let host = base;
      for (let n = 2; taken.has(host); n++) host = `${base}-${n}`;
      taken.add(host);
      return { machine, host };
    });
}

/** A word of ssh_config: quoted when it holds a space or a quote. */
function word(s: string): string {
  return /[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
}

/** The text of ~/.ssh/tunelo_config; `self` is the command that runs tunelo (selfCommand). */
export function tuneloSshConfig(list: readonly SiblingMachine[], self: readonly string[], platform: NodeJS.Platform): string {
  const lines = [
    "# Written by tunelo: the account's other machines, `ssh <name>.tunelo`.",
    "# tunelo rewrites this file when the machines change; `tunelo uninstall` removes it.",
  ];
  for (const { machine, host } of sshHostNames(list)) {
    lines.push("", `Host ${host}.tunelo`);
    if (machine.serviceUser) lines.push(`  User ${word(machine.serviceUser)}`);
    // ssh reads a backslash in ProxyCommand as an escape: Windows takes forward slashes in the path as well.
    const command = platform === "win32" ? self.map((part) => part.replace(/\\/g, "/")) : self;
    lines.push(`  ProxyCommand ${[...command, "connect", machine.id, "22"].map(word).join(" ")}`);
    if (platform !== "win32") lines.push("  ControlMaster auto", "  ControlPath ~/.ssh/tunelo-%C", "  ControlPersist 10m");
  }
  return `${lines.join("\n")}\n`;
}

export type SshPaths = { dir: string; config: string; tunelo: string };

export function sshPaths(home: string): SshPaths {
  const dir = join(home, ".ssh");
  return { dir, config: join(dir, "config"), tunelo: join(dir, TUNELO_SSH_FILE) };
}

/** Whether ~/.ssh/config includes tunelo's file. */
export function hasInclude(p: SshPaths): boolean {
  try {
    return INCLUDE_RE.test(readFileSync(p.config, "utf8"));
  } catch {
    return false;
  }
}

/** Puts the Include line at the top of ~/.ssh/config (created 0600 when missing); false when it was there. */
export function addInclude(p: SshPaths): boolean {
  mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  const text = existsSync(p.config) ? readFileSync(p.config, "utf8") : "";
  if (INCLUDE_RE.test(text)) return false;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  // At the top: an Include under a Host line would apply only to that host.
  writeFileSync(p.config, `${INCLUDE_LINE}${eol}${text}`, { mode: 0o600 });
  return true;
}

/** Takes the Include line out of ~/.ssh/config and deletes tunelo's file; false when there was nothing. */
export function removeSshSetup(p: SshPaths): boolean {
  let changed = false;
  if (existsSync(p.config)) {
    const text = readFileSync(p.config, "utf8");
    const kept = text.replace(/^[ \t]*Include[ \t]+~\/\.ssh\/tunelo_config[ \t]*(\r?\n|$)/gm, "");
    if (kept !== text) {
      writeFileSync(p.config, kept);
      changed = true;
    }
  }
  if (existsSync(p.tunelo)) {
    rmSync(p.tunelo, { force: true });
    changed = true;
  }
  return changed;
}

/** Writes tunelo's file when its text changed; true when it wrote. */
export function writeTuneloSsh(p: SshPaths, text: string): boolean {
  try {
    if (readFileSync(p.tunelo, "utf8") === text) return false;
  } catch {
    // Not there yet.
  }
  mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  writeFileSync(p.tunelo, text, { mode: 0o600 });
  chmodSync(p.tunelo, 0o600);
  return true;
}
