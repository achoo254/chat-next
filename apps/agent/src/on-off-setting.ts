// A switch of the machine kept in a file of its own in the config folder
// (`mcp-local-writes.json`, `machine-ssh.json`): off unless the file says
// `{"enabled": true}`, or for a switch that is on by default
// (`session-messages-switch.json`), on until a file says otherwise. Apart from config.json so the command that changes it
// can write it while the service runs; read again whenever it changed on
// disk, written under a lock, and anything unreadable counts as off.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { withFileLock, writePrivateFile } from "@tunelo/client";

export class OnOffSetting {
  readonly file: string;
  private cache: { key: string; enabled: boolean } | undefined;

  constructor(
    dir: string,
    fileName: string,
    private readonly byDefault = false,
  ) {
    this.file = join(dir, fileName);
  }

  /** On only when the file says so; with no file, the switch's default. */
  enabled(): boolean {
    let key: string;
    try {
      const st = statSync(this.file);
      key = `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      return this.byDefault;
    }
    if (this.cache?.key !== key) {
      let enabled: boolean;
      try {
        enabled = (JSON.parse(readFileSync(this.file, "utf8")) as { enabled?: unknown }).enabled === true;
      } catch {
        enabled = false;
      }
      this.cache = { key, enabled };
    }
    return this.cache.enabled;
  }

  /** Writes the setting atomically, under the lock; returns it as now on disk. */
  async set(enabled: boolean): Promise<boolean> {
    return withFileLock(`${this.file}.lock`, async () => {
      writePrivateFile(this.file, `${JSON.stringify({ enabled }, null, 2)}\n`);
      this.cache = undefined;
      return this.enabled();
    });
  }
}
