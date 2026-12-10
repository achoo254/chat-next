// `tunelo machines`: the account's other machines this machine may link to
// (ADR 0048), as the last heartbeat listed them.
// - `machines [--json]` lists them: name, OS, the `ssh <host>.tunelo` name
//   and the user it logs in as, whether the machine is online, and whether
//   its key is the one seen before; and whether this machine lets them SSH
//   in;
// - `machines trust <machine>` takes the key the account lists now for a
//   machine whose key changed (a reinstall), after asking the person at the
//   terminal. Only a person at a terminal may run it: an AI client's shell
//   tool or a script has no terminal, so it cannot take a key for itself.
//   This is a speed bump against a model acting on its own, as
//   `config mcp-local-writes` is, not a wall against code of the same user.
// With the service running the change goes through its control channel (the
// service owns the config); without it the command writes the config itself.
// Every change goes to the consent log.
import { join } from "node:path";
import type { Command } from "commander";
import { z } from "zod";
import { ConfigStore, type SiblingMachine, deviceLabel } from "../config.ts";
import { MACHINE_SSH_FILE } from "../machine-peer/pipe-host.ts";
import { sshHostNames } from "../machine-peer/ssh-config.ts";
import { OnOffSetting } from "../on-off-setting.ts";
import { AuditLog } from "../safety/audit-log.ts";
import type { Terminal } from "./mcp-local-writes.ts";

type Exits = <A extends unknown[]>(run: (...args: A) => Promise<number>) => (...args: A) => Promise<void>;

export const TRUST_NEEDS_TERMINAL =
  "tunelo: taking another machine's new key needs a person at a terminal. Run `tunelo machines trust <machine>` yourself in a terminal window (not from an AI client, a script or a pipe) and type yes when asked.";

const trustInput = z.object({ machine: z.string().min(1).max(64) });

/** Takes the listed key of target as the one it holds; the consent log says so. */
function trustMachine(config: ConfigStore, audit: AuditLog, target: string): SiblingMachine {
  const m = config.findSibling(target);
  if (!m) throw new Error(`no other machine of the account is called ${target}: \`tunelo machines\` lists them`);
  config.pinMachineKey(m.id, m.key);
  audit.write({ device: "local", action: "machine_key_trust", path: `machine ${deviceLabel(m.key, m.name)}`, detail: "" });
  return m;
}

/** What the routes use of the machine: its config and the consent log. */
type MachinesTarget = { machine?: { readonly config: ConfigStore; readonly audit: AuditLog } | undefined };

/** The control channel's routes of these commands (control-socket.ts). */
export const MACHINES_ROUTES: Readonly<Record<string, (target: MachinesTarget, input: unknown) => unknown>> = {
  "POST /machines/trust": (t, input) => {
    if (!t.machine) throw new Error("this tunelo runs tunnels only");
    const m = trustMachine(t.machine.config, t.machine.audit, trustInput.parse(input).machine);
    return { id: m.id, name: m.name };
  },
};

export type MachinesDeps = {
  dir: string;
  call: (method: string, path: string, input?: unknown) => Promise<unknown>;
  running: () => Promise<boolean>;
  term: Terminal;
};

/** `tunelo machines [--json]`. */
export async function machinesListCommand(deps: MachinesDeps, json: boolean): Promise<number> {
  const config = new ConfigStore(deps.dir);
  const hosts = new Map(sshHostNames(config.siblingMachines()).map((h) => [h.machine.id, `${h.host}.tunelo`]));
  const list = config.siblingMachines().map((m) => ({
    id: m.id,
    name: m.name,
    os: m.os,
    ssh: hosts.get(m.id) ?? "",
    sshUser: m.serviceUser,
    online: m.tunnelUrl !== "",
    key: config.machineKeyState(m),
  }));
  const machineSsh = new OnOffSetting(deps.dir, MACHINE_SSH_FILE).enabled();
  if (json) {
    deps.term.print(JSON.stringify({ machineSsh, machines: list }, null, 2));
    return 0;
  }
  deps.term.print(`SSH into this machine from the others: ${machineSsh ? "on" : "off"} (\`tunelo config machine-ssh\`).`);
  if (list.length === 0) {
    deps.term.print("No other machine of the account is listed yet (the list comes with each heartbeat to Chat).");
    return 0;
  }
  const keyText: Record<ReturnType<ConfigStore["machineKeyState"]>, string> = { new: "not linked yet", known: "key as before", changed: "KEY CHANGED: `tunelo machines trust` if you reinstalled it" };
  for (const m of list) {
    deps.term.print(`${m.name}  ${m.os || "?"}  ssh ${m.ssh} as ${m.sshUser || "?"}  ${m.online ? "online" : "offline"}  ${keyText[m.key]}`);
  }
  return 0;
}

/** `tunelo machines trust <machine>`. */
export async function machinesTrustCommand(deps: MachinesDeps, target: string): Promise<number> {
  const config = new ConfigStore(deps.dir);
  const m = config.findSibling(target);
  if (!m) throw new Error(`no other machine of the account is called ${target}: \`tunelo machines\` lists them`);
  if (config.machineKeyState(m) !== "changed") {
    deps.term.print(`${m.name}: its key is the one seen before (or it was never linked); nothing to take.`);
    return 0;
  }
  if (!deps.term.interactive) {
    deps.term.printError(TRUST_NEEDS_TERMINAL);
    return 1;
  }
  deps.term.print(`${m.name} now holds another key than the one this machine saw before. That happens when tunelo was reinstalled there without its key.`);
  deps.term.print("If you did not reinstall it, do not take the key: someone may stand in for that machine.");
  const answer = (await deps.term.ask(`Type "yes" to take ${m.name}'s new key: `).catch(() => "")).trim().toLowerCase();
  if (answer !== "yes") {
    deps.term.print("Nothing changed: links to that machine stay refused.");
    return 1;
  }
  if (await deps.running()) await deps.call("POST", "/machines/trust", { machine: m.id });
  else trustMachine(config, new AuditLog(join(deps.dir, "audit.jsonl")), m.id);
  deps.term.print(`${m.name}'s new key is taken: links to it open again.`);
  return 0;
}

/** Adds `tunelo machines`; deps reach the running service (built by the CLI, which owns the control channel). */
export function registerMachinesCommand(program: Command, exits: Exits, deps: () => MachinesDeps): void {
  const machines = program
    .command("machines")
    .description("the account's other machines this machine may link to (ssh <machine>.tunelo): name, OS, ssh user, online, key")
    .option("--json", "as JSON")
    .action(exits((options: { json?: boolean }) => machinesListCommand(deps(), options.json === true)));
  machines
    .command("trust <machine>")
    .description("take the new key of a machine you reinstalled (asks in a terminal)")
    .action(exits((target: string) => machinesTrustCommand(deps(), target)));
}
