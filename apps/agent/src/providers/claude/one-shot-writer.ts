// One answer from `claude -p` for a prompt on stdin (a commit message): no
// tool, no setting source (so no project settings, hooks or CLAUDE.md), no MCP
// server, no slash command, no saved session. It runs as the account picked on
// the machine, from the home folder, never in the workspace.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { claudeEnv } from "./accounts/account.ts";
import type { TextWriter, WriteRequest } from "../types.ts";

/** Claude's pick for short writing: quick, and light on the plan's usage. */
export const WRITER_MODEL = "haiku";
/** The environment the service's own background writing adds (Knowledge Base, memory sync): no memory of earlier sessions. */
export const ANALYSIS_ENV: Readonly<Record<string, string>> = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };
/** Longest answer kept; a commit message is far shorter. */
const MAX_OUTPUT_CHARS = 64 * 1024;

export function writerArgs(model: string): string[] {
  return ["-p", "--tools", "", "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--output-format", "text", "--model", model];
}

/** `models`: Claude's own model ids; any other asked model falls back to WRITER_MODEL. */
export function claudeWriter(findBinary: () => Promise<string | null>, models: readonly string[]): TextWriter {
  return {
    async write(req: WriteRequest): Promise<string> {
      const bin = await findBinary();
      if (!bin) throw new Error("claude is not installed");
      const model = req.model !== undefined && models.includes(req.model) ? req.model : WRITER_MODEL;
      return runOnce(bin, writerArgs(model), req);
    },
  };
}

function runOnce(bin: string, args: string[], req: WriteRequest): Promise<string> {
  return new Promise((resolve, reject) => {
    if (req.signal?.aborted) return reject(new Error("claude was stopped"));
    const child = spawn(bin, args, { cwd: homedir(), env: claudeEnv(req.account?.dir, { ...req.env }), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("claude took too long"));
    }, req.timeoutMs);
    const stop = () => {
      clearTimeout(timer);
      child.kill("SIGTERM");
      reject(new Error("claude was stopped"));
    };
    req.signal?.addEventListener("abort", stop, { once: true });
    child.on("close", () => req.signal?.removeEventListener("abort", stop));
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (out.length < MAX_OUTPUT_CHARS) out += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      err = (err + chunk).slice(-4000);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && out.trim() !== "") return resolve(out.trim());
      reject(new Error(failureReason(err, code)));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(req.prompt);
  });
}

/**
 * Why a `claude -p` run failed: the last line of its stderr that is not a
 * warning. Claude Code warns there about things that did not stop the run
 * (a sign-in that ends soon), and such a line must not hide the real error.
 */
export function failureReason(stderr: string, code: number | null): string {
  const lines = stderr.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  const real = lines.filter((l) => !/^warning\b/i.test(l)).pop();
  if (real !== undefined) return real;
  return code === 0 ? "claude gave no answer" : `claude exited with ${code ?? "a signal"}`;
}
