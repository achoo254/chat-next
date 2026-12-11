// `tunelo config session-messages [on|off]` (ADR 0048): whether AI sessions
// of the account's other machines may send messages to this machine's
// sessions. On by default: a message only waits for the owner, who puts it
// into the session or drops it from a device, so turning it on asks nothing.
// Off refuses new messages; those already waiting stay until decided or
// expired. The service owns the switch; without the service, the command
// writes the file and the consent log itself.
import { join } from "node:path";
import type { Command } from "commander";
import { z } from "zod";
import { SESSION_MESSAGES_SWITCH_FILE } from "../machine-peer/session-messages.ts";
import { OnOffSetting } from "../on-off-setting.ts";
import { AuditLog } from "../safety/audit-log.ts";
import type { MachineSshDeps } from "./machine-ssh.ts";

type Exits = <A extends unknown[]>(run: (...args: A) => Promise<number>) => (...args: A) => Promise<void>;

const switchInput = z.object({ enabled: z.boolean() });

type SessionMessagesTarget = { machine?: { setSessionMessages(on: boolean): Promise<boolean> } | undefined };

/** The control channel's route of the command (control-socket.ts). */
export const SESSION_MESSAGES_ROUTES: Readonly<Record<string, (target: SessionMessagesTarget, input: unknown) => unknown>> = {
  "POST /session-messages": async (t, input) => {
    if (!t.machine) throw new Error("this tunelo runs tunnels only");
    return { enabled: await t.machine.setSessionMessages(switchInput.parse(input).enabled) };
  },
};

export function describeSessionMessages(enabled: boolean): string[] {
  return enabled
    ? [
        "Messages from the AI sessions of the account's other machines: on (default).",
        "Each one waits on this machine until you put it into its session or drop it from a device, unless you let the two sessions talk for the whole session.",
        "Turn it off with `tunelo config session-messages off`.",
      ]
    : ["Messages from the AI sessions of the account's other machines: off.", "Turn it on with `tunelo config session-messages on`."];
}

/** `tunelo config session-messages [on|off]`. */
export async function sessionMessagesCommand(action: string | undefined, deps: Pick<MachineSshDeps, "dir" | "call" | "running" | "term">): Promise<number> {
  const chosen = (action ?? "status").toLowerCase();
  if (!["on", "off", "status"].includes(chosen)) throw new Error(`unknown action ${chosen}: use on or off`);
  const setting = new OnOffSetting(deps.dir, SESSION_MESSAGES_SWITCH_FILE, true);
  let enabled = setting.enabled();
  if (chosen !== "status") {
    const on = chosen === "on";
    if (await deps.running()) {
      enabled = switchInput.parse(await deps.call("POST", "/session-messages", { enabled: on })).enabled;
    } else {
      enabled = await setting.set(on);
      new AuditLog(join(deps.dir, "audit.jsonl")).write({ device: "local", action: "session_messages_switch", path: "", detail: enabled ? "on" : "off" });
    }
  }
  for (const line of describeSessionMessages(enabled)) deps.term.print(line);
  return 0;
}

/** Adds `tunelo config session-messages`. */
export function registerSessionMessagesCommand(config: Command, exits: Exits, deps: () => Pick<MachineSshDeps, "dir" | "call" | "running" | "term">): void {
  config
    .command("session-messages [action]", { hidden: true })
    .description("let the AI sessions of the account's other machines send messages to this machine's sessions: on (default), off; no action shows the state")
    .action(exits((action: string | undefined) => sessionMessagesCommand(action, deps())));
}
