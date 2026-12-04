// What a Chat conversation's AI session may never touch, whatever its permission mode: files that hold secrets by
// name (also inside a repo, which the folder list of sensitive-paths.ts does not see), and anything that writes or
// runs a credential. Decided before the tool runs, so it holds under bypassPermissions and an allow rule.
import { basename } from "node:path";
import { hideCredentialShapes } from "../mcp/credential-shapes.ts";
import { mentionsSensitive } from "./sensitive-paths.ts";

const SECRET_NAME = /^(\.env(\.[\w.-]+)?|[\w.-]+\.(pem|key|p12|pfx|keystore|jks)|id_(rsa|ed25519|ecdsa|dsa)|\.netrc|\.npmrc|\.pgpass|\.git-credentials|credentials(\.json)?|service-account[\w.-]*\.json)$/i;
// A file that only shows what a real one looks like.
const TEMPLATE_NAME = /\.(example|sample|template|dist)$/i;

/** True when a file's name says it holds secrets (`.env`, `*.pem`, `id_rsa`…); templates such as `.env.example` do not. */
export function isSecretFileName(path: string): boolean {
  if (GIT_CONFIG.test(path.replace(/\\/g, "/"))) return true;
  const name = basename(path.replace(/\\/g, "/"));
  return SECRET_NAME.test(name) && !TEMPLATE_NAME.test(name);
}

// A repo's own config can hold a token inside a remote URL.
const GIT_CONFIG = /(?:^|[\s"'=:/\\])\.git[/\\]config(?=$|[\s"';|&<>)])/i;

const NAME_IN_TEXT = /(?:^|[\s"'=:/\\])(\.env(?:\.[\w.-]+)?|[\w.-]*\*?[\w.-]*\.(?:pem|key|p12|pfx|keystore|jks)|id_(?:rsa|ed25519|ecdsa|dsa)|\.netrc|\.npmrc|\.pgpass|\.git-credentials)(?=$|[\s"';|&<>)*])/gi;

/** True when a command or pattern names a secret file. */
function namesSecretFile(text: string): boolean {
  if (GIT_CONFIG.test(text)) return true;
  for (const m of text.matchAll(NAME_IN_TEXT)) if (m[1] && isSecretFileName(m[1].replace(/\*/g, "x"))) return true;
  return false;
}

export type PanelGuardContext = { cwd: string; isSensitive: (path: string) => boolean };

const PATH_KEYS = ["file_path", "notebook_path", "path"] as const;
const CONTENT_KEYS = ["content", "new_string", "new_source", "command"] as const;

/** Why a tool call is refused in a Chat conversation's session, or undefined when it may go on. */
export function panelGuardRefusal(toolName: string, input: Record<string, unknown>, ctx: PanelGuardContext): string | undefined {
  for (const key of PATH_KEYS) {
    const value = input[key];
    if (typeof value !== "string" || value === "") continue;
    if (isSecretFileName(value)) return "A file that holds secrets by its name is closed to a chat's AI session.";
    if (ctx.isSensitive(value)) return "That folder is closed to a chat's AI session.";
  }
  for (const key of ["glob", "pattern"] as const) {
    const value = input[key];
    if (typeof value === "string" && namesSecretFile(value)) return "Searching for secret files is closed to a chat's AI session.";
  }
  const command = input.command;
  if (typeof command === "string") {
    if (namesSecretFile(command)) return "A command that names a secret file is closed to a chat's AI session.";
    if (mentionsSensitive(command, ctx.isSensitive, { cwd: ctx.cwd })) return "A command that reaches a sensitive folder is closed to a chat's AI session.";
  }
  for (const key of CONTENT_KEYS) {
    const value = input[key];
    if (typeof value === "string" && hideCredentialShapes(value) !== value) {
      return toolName === "Bash" ? "A command that carries a credential is closed to a chat's AI session." : "Writing a credential is closed to a chat's AI session.";
    }
  }
  return undefined;
}
