// A folder dropped onto a session's terminal (FolderLocate): the browser
// gives the page only the folder's name and some of its entries, never where
// it is, so the machine looks for it on its own disks. Spotlight answers on
// macOS in a fraction of a second; elsewhere (or when Spotlight finds
// nothing) a bounded walk of the user's home folder does. A folder tunelo may
// not enter (macOS protection not granted yet, a sensitive folder) is never
// opened: one found there by Spotlight still counts on its name alone.
import { execFile } from "node:child_process";
import { readdirSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export type FolderLocateOptions = {
  /** Whether tunelo may open the folder (MacFolders.allows and not sensitive). */
  mayEnter: (path: string) => boolean;
  /** Folders named `name` that Spotlight knows; [] when it has none or there is no Spotlight. */
  spotlight?: (name: string) => Promise<string[]>;
  home?: string;
  /** The walk's limits: folders opened, and how deep below home. */
  maxDirs?: number;
  maxDepth?: number;
};

/** Entries compared at most: enough to tell folders of the same name apart. */
const MAX_ENTRIES = 32;
const SPOTLIGHT_TIMEOUT_MS = 5000;
/** Never worth walking into: tools' caches and the system's own data. */
const SKIPPED = new Set(["node_modules", "Library", "AppData", "$RECYCLE.BIN", "System Volume Information"]);

/** A folder name a drop can carry: one path segment. */
export function validFolderName(name: string): boolean {
  return name !== "" && name !== "." && name !== ".." && !/[/\\\0]/.test(name);
}

/** How many of `entries` the folder holds; null when it may not or cannot be opened. */
function matches(dir: string, entries: readonly string[], mayEnter: (path: string) => boolean): number | null {
  if (!mayEnter(dir)) return null;
  try {
    const names = new Set(readdirSync(dir));
    return entries.filter((e) => names.has(e)).length;
  } catch {
    return null;
  }
}

/**
 * The best of the folders named alike: the one holding the most of `entries`
 * (all of them when it could be opened); one that could not be opened counts
 * only when no opened one holds them all.
 */
function pick(candidates: readonly string[], entries: readonly string[], mayEnter: (path: string) => boolean): string {
  let unopened = "";
  for (const dir of candidates) {
    const held = matches(dir, entries, mayEnter);
    if (held === null) {
      if (unopened === "") unopened = dir;
      continue;
    }
    if (held === entries.length) return dir;
  }
  return unopened;
}

/** Folders named `name` under `home`, breadth first, within the limits; never into one tunelo may not enter. */
export function walkFor(name: string, home: string, mayEnter: (path: string) => boolean, maxDirs: number, maxDepth: number): string[] {
  const found: string[] = [];
  let queue: string[] = [home];
  let opened = 0;
  for (let depth = 0; depth <= maxDepth && queue.length > 0; depth++) {
    const next: string[] = [];
    for (const dir of queue) {
      if (opened >= maxDirs) return found;
      if (!mayEnter(dir)) continue;
      opened++;
      let items: Dirent[];
      try {
        items = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const item of items) {
        if (!item.isDirectory() || item.name.startsWith(".") || SKIPPED.has(item.name)) continue;
        const path = join(dir, item.name);
        if (item.name === name) found.push(path);
        next.push(path);
      }
    }
    queue = next;
  }
  return found;
}

/** Spotlight's folders named exactly `name` (macOS); [] when mdfind fails or takes too long. */
export function spotlightFolders(name: string): Promise<string[]> {
  const quoted = name.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\*/g, "\\*");
  const query = `kMDItemFSName == "${quoted}" && kMDItemContentType == "public.folder"`;
  return new Promise((done) => {
    execFile("/usr/bin/mdfind", [query], { timeout: SPOTLIGHT_TIMEOUT_MS, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) return done([]);
      done(
        stdout
          .split("\n")
          .filter((p) => p !== "" && basename(p) === name)
          .sort((a, b) => a.length - b.length),
      );
    });
  });
}

/** The path of the dropped folder on this machine; "" when none was found. */
export async function locateFolder(name: string, entries: readonly string[], opts: FolderLocateOptions): Promise<string> {
  if (!validFolderName(name)) return "";
  const wanted = [...new Set(entries.filter(validFolderName))].slice(0, MAX_ENTRIES);
  const fromSpotlight = opts.spotlight ? pick(await opts.spotlight(name), wanted, opts.mayEnter) : "";
  if (fromSpotlight !== "") return fromSpotlight;
  const home = opts.home ?? homedir();
  return pick(walkFor(name, home, opts.mayEnter, opts.maxDirs ?? 20000, opts.maxDepth ?? 5), wanted, opts.mayEnter);
}
