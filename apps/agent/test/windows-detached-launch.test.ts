// Starting the agent's loop on Windows: from an SSH session (session 0) it goes
// to the owner's desktop session through a one-off task, otherwise through WMI.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detachedLaunchScript } from "../src/windows-detached-launch.ts";

describe("detachedLaunchScript", () => {
  it("quotes a loop path with a quote and spaces for both ways of starting it", () => {
    const script = detachedLaunchScript(String.raw`C:\Users\o'neil x\tunelo\run-agent.vbs`);
    expect(script).toContain(String.raw`-Argument '"C:\Users\o''neil x\tunelo\run-agent.vbs"'`);
    expect(script).toContain(String.raw`CommandLine = 'wscript.exe "C:\Users\o''neil x\tunelo\run-agent.vbs"'`);
  });

  it("takes the desktop-session way only from session 0, removes its task, and falls back to WMI", () => {
    const script = detachedLaunchScript("x.vbs");
    expect(script).toContain("SessionId -eq 0");
    expect(script).toContain("-LogonType Interactive");
    expect(script).toMatch(/finally \{\n\s+Unregister-ScheduledTask -TaskName \$name/);
    expect(script.trimEnd().endsWith("exit $r.ReturnValue")).toBe(true);
  });

  it.runIf(process.platform === "win32")("starts the loop script for real", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tunelo launch '"));
    try {
      const marker = join(dir, "ran.txt");
      const vbs = join(dir, "loop.vbs");
      writeFileSync(vbs, `CreateObject("Scripting.FileSystemObject").CreateTextFile("${marker}").Write "ran"\r\n`);
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", detachedLaunchScript(vbs)], { windowsHide: true });
      for (let i = 0; i < 50 && !existsSync(marker); i++) await new Promise((r) => setTimeout(r, 100));
      expect(readFileSync(marker, "utf8")).toBe("ran");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
