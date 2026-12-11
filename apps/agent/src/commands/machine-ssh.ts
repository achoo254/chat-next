// SSH between machines of one account over tunelo (ADR 0048):
// - `tunelo config machine-ssh [on|off]` on the machine others SSH into:
//   off by default; on asks the person at a terminal to type "yes" (an AI
//   client's shell tool or a script has no terminal, the same speed bump as
//   `config mcp-local-writes`), off always works and closes every open pipe.
// - `tunelo ssh setup` on the machine SSH runs from: `ssh <machine>.tunelo`
//   (machine-peer/ssh-config.ts).
// - `tunelo connect <machine> 22`, which ssh runs as its ProxyCommand:
//   stdin and stdout are the SSH bytes, so it prints nothing else there
//   (errors go to stderr, exit 255 as ssh's own failures do).
// The service opens the link and the pipe and owns the switch; without the
// service, the switch command writes the file and the consent log itself.
import { connect as netConnect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Command } from "commander";
import { z } from "zod";
import { ConfigStore } from "../config.ts";
import { MACHINE_SSH_FILE, NO_SSH_SERVER, SSH_PORT } from "../machine-peer/pipe-host.ts";
import type { PipeDoor } from "../machine-peer/pipe-client.ts";
import { addInclude, sshHostNames, sshPaths, tuneloSshConfig, writeTuneloSsh } from "../machine-peer/ssh-config.ts";
import { OnOffSetting } from "../on-off-setting.ts";
import { selfCommand } from "../service.ts";
import { AuditLog } from "../safety/audit-log.ts";
import type { Terminal } from "./mcp-local-writes.ts";
import { termCommand } from "./term.ts";

type Exits = <A extends unknown[]>(run: (...args: A) => Promise<number>) => (...args: A) => Promise<void>;

export const MACHINE_SSH_NEEDS_TERMINAL =
  "tunelo: letting other machines SSH in needs a person at a terminal. Run `tunelo config machine-ssh on` yourself in a terminal window (not from an AI client, a script or a pipe) and type yes when asked.";

const CONFIRM_QUESTION =
  'Every machine of your account, and an AI running on one of them, could then open SSH into this machine (your SSH keys still decide who logs in) and a shell with `tunelo term`, which asks for no key: this switch is its only gate. Type "yes" to turn it on: ';

export function describeMachineSsh(enabled: boolean): string[] {
  return enabled
    ? [
        "SSH from the account's other machines: on.",
        "They reach port 22 of this machine through tunelo (`ssh <this machine>.tunelo` once `tunelo ssh setup` ran there); your SSH server and keys still decide who logs in. They also open a shell with `tunelo term <this machine>`, without an SSH key. Every connection goes to the consent log and to your devices as a push.",
        "Turn it off with `tunelo config machine-ssh off`.",
      ]
    : ["SSH from the account's other machines: off (default).", "Turn it on with `tunelo config machine-ssh on` in a terminal."];
}

const switchInput = z.object({ enabled: z.boolean() });
const pipeInput = z.object({ machine: z.string().min(1).max(64), port: z.number().int() });
const doorSchema = z.object({ port: z.number().int().min(1).max(65535), token: z.string().regex(/^[0-9a-f]{64}$/) });

/** What the routes use of the running machine. */
type MachineSshTarget = {
  machine?: { setMachineSsh(on: boolean): Promise<boolean>; openMachinePipe(target: string, port: number): Promise<PipeDoor> } | undefined;
};

/** The control channel's routes of these commands (control-socket.ts). */
export const MACHINE_SSH_ROUTES: Readonly<Record<string, (target: MachineSshTarget, input: unknown) => unknown>> = {
  /** `tunelo config machine-ssh on|off` (the command asked the person first). */
  "POST /machine-ssh": async (t, input) => {
    if (!t.machine) throw new Error("this tunelo runs tunnels only");
    return { enabled: await t.machine.setMachineSsh(switchInput.parse(input).enabled) };
  },
  /** `tunelo connect`: a pipe to another machine and the one-time door to take it at. */
  "POST /machines/pipe": (t, input) => {
    if (!t.machine) throw new Error("this tunelo runs tunnels only");
    const { machine, port } = pipeInput.parse(input);
    return t.machine.openMachinePipe(machine, port);
  },
};

export type MachineSshDeps = {
  dir: string;
  call: (method: string, path: string, input?: unknown) => Promise<unknown>;
  running: () => Promise<boolean>;
  term: Terminal;
};

/** `tunelo config machine-ssh [on|off]`. */
export async function machineSshCommand(action: string | undefined, deps: MachineSshDeps): Promise<number> {
  const chosen = (action ?? "status").toLowerCase();
  if (!["on", "off", "status"].includes(chosen)) throw new Error(`unknown action ${chosen}: use on or off`);
  const setting = new OnOffSetting(deps.dir, MACHINE_SSH_FILE);
  let enabled = setting.enabled();
  if (chosen === "on" && !enabled) {
    if (!deps.term.interactive) {
      deps.term.printError(MACHINE_SSH_NEEDS_TERMINAL);
      return 1;
    }
    const answer = (await deps.term.ask(CONFIRM_QUESTION).catch(() => "")).trim().toLowerCase();
    if (answer !== "yes") {
      deps.term.print("Nothing changed: SSH from other machines stays off.");
      return 1;
    }
  }
  if (chosen !== "status") {
    const on = chosen === "on";
    if (await deps.running()) {
      // The service writes it and closes the open pipes at once when it goes off.
      enabled = z.object({ enabled: z.boolean() }).parse(await deps.call("POST", "/machine-ssh", { enabled: on })).enabled;
    } else {
      enabled = await setting.set(on);
      new AuditLog(join(deps.dir, "audit.jsonl")).write({ device: "local", action: "machine_ssh_switch", path: "", detail: enabled ? "on" : "off" });
    }
  }
  for (const line of describeMachineSsh(enabled)) deps.term.print(line);
  return 0;
}

/** `tunelo ssh setup`: includes tunelo's file in ~/.ssh/config and writes it. */
export function sshSetupCommand(dir: string, term: Terminal, env: { home: string; platform: NodeJS.Platform; self: readonly string[] }): number {
  const paths = sshPaths(env.home);
  const added = addInclude(paths);
  const list = new ConfigStore(dir).siblingMachines();
  writeTuneloSsh(paths, tuneloSshConfig(list, env.self, env.platform));
  term.print(added ? "Added `Include ~/.ssh/tunelo_config` at the top of ~/.ssh/config." : "~/.ssh/config includes tunelo's file already.");
  const hosts = sshHostNames(list);
  if (hosts.length === 0) term.print("No other machine of the account is listed yet: tunelo adds each one to ~/.ssh/tunelo_config as it comes.");
  for (const { machine, host } of hosts) term.print(`  ssh ${host}.tunelo  (${machine.name}${machine.serviceUser ? `, as ${machine.serviceUser}` : ""})`);
  term.print("A machine lets you in only once `tunelo config machine-ssh on` ran on it, and it needs an SSH server.");
  return 0;
}

/** Where `tunelo connect` reads and writes the SSH bytes, and says what went wrong. */
export type ConnectIo = { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream; printError: (line: string) => void };

/** `tunelo connect <machine> <port>`: resolves with the exit code once the pipe closed. */
export async function connectCommand(dir: string, target: string, portText: string, io: ConnectIo, call: MachineSshDeps["call"]): Promise<number> {
  if (portText !== String(SSH_PORT)) {
    io.printError(`tunelo connect: only port ${SSH_PORT} (SSH) reaches another machine of the account, not ${portText}`);
    return 2;
  }
  let door: PipeDoor;
  try {
    door = doorSchema.parse(await call("POST", "/machines/pipe", { machine: target, port: SSH_PORT }));
  } catch (err) {
    const message = (err as Error).message;
    io.printError(`tunelo: ${message}`);
    if (message.includes(NO_SSH_SERVER)) io.printError(`tunelo: a shell without SSH meanwhile: tunelo term ${target}`);
    return 255;
  }
  return new Promise((resolve) => {
    const socket = netConnect({ host: "127.0.0.1", port: door.port, allowHalfOpen: true });
    socket.setNoDelay(true);
    socket.once("connect", () => {
      socket.write(`${door.token}\n`);
      // stdin ending (ssh closed its side) ends the socket's writing half only.
      io.stdin.pipe(socket);
      socket.pipe(io.stdout);
    });
    socket.on("error", (err) => io.printError(`tunelo: the pipe broke (${err.message})`));
    // The process exits right after: what ssh has not read yet must leave stdout first (a pipe writes later on macOS).
    socket.on("close", (hadError) => io.stdout.write("", () => resolve(hadError ? 255 : 0)));
  });
}

/** Adds `tunelo config machine-ssh`, `tunelo ssh setup`, `tunelo connect` and `tunelo term`. */
export function registerMachineSshCommands(program: Command, config: Command, exits: Exits, deps: () => MachineSshDeps): void {
  config
    .command("machine-ssh [action]", { hidden: true })
    .description("let the account's other machines SSH into this one through tunelo: on (asks in a terminal), off (default); no action shows the state")
    .action(exits((action: string | undefined) => machineSshCommand(action, deps())));
  program
    .command("ssh")
    .description("ssh <machine>.tunelo to the account's other machines")
    .command("setup")
    .description("add one Include line to ~/.ssh/config so `ssh <machine>.tunelo` works; tunelo keeps ~/.ssh/tunelo_config up to date")
    .action(
      exits(() => {
        const { dir, term } = deps();
        return Promise.resolve(sshSetupCommand(dir, term, { home: homedir(), platform: process.platform, self: selfCommand() }));
      }),
    );
  program
    .command("connect <machine> <port>", { hidden: true })
    .description("carry SSH to another machine of the account (ssh runs it as ProxyCommand)")
    .action(
      exits((target: string, port: string) => {
        const d = deps();
        return connectCommand(d.dir, target, port, { stdin: process.stdin, stdout: process.stdout, printError: (line) => console.error(line) }, d.call);
      }),
    );
  program
    .command("term <machine>")
    .description("a shell of another machine of the account in this terminal, without SSH (it needs `tunelo config machine-ssh on` there)")
    .action(exits((target: string) => termCommand(target, { stdin: process.stdin, stdout: process.stdout, printError: (line) => console.error(line) }, deps().call)));
}
