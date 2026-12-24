// What the AI's sessions got done on each repository's main branch, by local
// day: the commits made while a session of that repository ran (from its
// first call to OUTCOME_GRACE_MS after its last), of them the useful ones
// (in a green `ci` run on main, never reverted) and those reworked (a later
// `fix` commit within REWORK_MS changed one of their files).
//
// Read from the repository on the machine: `git log` of origin's main branch
// in one session folder per repository, and, for a GitHub repository, the
// newest successful `ci` run on main through the `gh` the machine has
// (`gh run list`). A commit is in a green run when it is an ancestor of that
// run's head. Without `gh`, a `ci` workflow or a GitHub repository, the CI
// condition is left out and the day says so (ciChecked false). GitHub is slow
// to answer, so a reader that does not ask for a fresh answer gets the last one
// at once, and an old one is asked again behind it.
//
// Only counts leave the machine: never a hash, a message or a path. A
// commit of the last REVERT_WINDOW_MS can still be reverted, so its day may
// lose useful work later.
import { gitRead } from "../projects/git.ts";
import { type GhRunner, execGh } from "../observatory/ci/gh-runner.ts";
import { githubRepoOf } from "../observatory/ci/github-repo.ts";
import { localDay } from "./ledger.ts";
import { mapLimit } from "./map-limit.ts";
import { OUTCOME_GRACE_MS } from "./outcomes.ts";

/** A later `fix` commit changing a file of an AI commit within this time is rework. */
export const REWORK_MS = 72 * 3_600_000;
/** A commit reverted within this time is not useful work. */
export const REVERT_WINDOW_MS = 7 * 24 * 3_600_000;

/** A session's span in one repository, with a folder of it on the machine (never sent). */
export type WorkSpan = { repoKey: string; cwd: string; firstAt: number; lastAt: number };

export type WorkDay = {
  repoKey: string;
  day: string;
  /** Commits on main made while a session of the repository ran. */
  aiCommits: number;
  /** Of them: in a green `ci` run on main (when checked) and not reverted. */
  useful: number;
  reverted: number;
  /** Of them: a `fix` commit changed one of their files within REWORK_MS. */
  reworked: number;
  /** The `ci` condition was checked for this repository. */
  ciChecked: boolean;
};

/** One commit of `git log`: its hash, commit time (ms), subject, the hashes its message reverts, its files. */
export type LogCommit = { hash: string; at: number; subject: string; reverts: string[]; files: string[] };

const RS = "\u001e";
const US = "\u001f";
const HASH = /^[0-9a-f]{40,64}$/;
const REVERTS = /This reverts commit ([0-9a-f]{40,64})/g;
const FIX = /^fix(\(|!|:)/i;
const TIMEOUT_MS = 5_000;
const LOG_MAX = 8 * 1024 * 1024;
const MAIN_REFS = ["origin/HEAD", "origin/main", "origin/master"] as const;
const CI_TTL_MS = 10 * 60_000;
/** Repositories read at the same time. */
const CONCURRENCY = 4;

/** The format of LOG_ARGS: one record per commit, then its files (`--name-only`). */
export const LOG_FORMAT = `--format=${RS}%H${US}%ct${US}%s${US}%b${US}`;

/** `git log LOG_FORMAT --name-only` → commits. */
export function parseWorkLog(out: string): LogCommit[] {
  const commits: LogCommit[] = [];
  for (const record of out.split(RS)) {
    const parts = record.split(US);
    const [hash = "", ct = "", subject = "", body = "", files = ""] = parts;
    if (!HASH.test(hash)) continue;
    const reverts = [...body.matchAll(REVERTS)].map((m) => m[1] ?? "").filter((h) => h !== "");
    commits.push({
      hash,
      at: Number(ct) * 1000,
      subject,
      reverts,
      files: files
        .split("\n")
        .map((f) => f.trim())
        .filter((f) => f !== ""),
    });
  }
  return commits;
}

/** Counts by day for one repository's main-branch commits, its sessions' spans and the commits in a green run (undefined: unchecked). */
export function countWork(repoKey: string, commits: readonly LogCommit[], spans: readonly WorkSpan[], green: ReadonlySet<string> | undefined): WorkDay[] {
  const inSession = (at: number) => spans.some((s) => at >= s.firstAt && at <= s.lastAt + OUTCOME_GRACE_MS);
  const reverted = new Set<string>();
  for (const c of commits) for (const h of c.reverts) reverted.add(h);
  const fixes = commits.filter((c) => FIX.test(c.subject));
  const byDay = new Map<string, WorkDay>();
  for (const c of commits) {
    if (!inSession(c.at)) continue;
    const day = localDay(c.at);
    let row = byDay.get(day);
    if (!row) byDay.set(day, (row = { repoKey, day, aiCommits: 0, useful: 0, reverted: 0, reworked: 0, ciChecked: green !== undefined }));
    row.aiCommits++;
    const isReverted = reverted.has(c.hash);
    if (isReverted) row.reverted++;
    else if (!green || green.has(c.hash)) row.useful++;
    const files = new Set(c.files);
    if (fixes.some((f) => f.hash !== c.hash && f.at > c.at && f.at - c.at <= REWORK_MS && f.files.some((x) => files.has(x)))) row.reworked++;
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

export type GitRun = (dir: string, args: readonly string[]) => Promise<string | undefined>;

const defaultGit: GitRun = (dir, args) => gitRead(dir, args, TIMEOUT_MS, LOG_MAX);

export class WorkReader {
  private readonly ci = new Map<string, { at: number; head: string | undefined }>();
  /** The questions to GitHub under way, by repository key. */
  private readonly asking = new Map<string, Promise<string | undefined>>();

  constructor(
    private readonly git: GitRun = defaultGit,
    private readonly gh: GhRunner = execGh,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * The work of every repository with a span, from `since` (Unix ms) on; a
   * repository git cannot read gives nothing. With `freshCi` it waits for
   * GitHub where the last answer is older than CI_TTL_MS.
   */
  async read(spans: readonly WorkSpan[], since: number, freshCi = false): Promise<WorkDay[]> {
    const byRepo = new Map<string, WorkSpan[]>();
    for (const s of spans) {
      if (s.cwd === "" || s.repoKey.startsWith("local:")) continue;
      const list = byRepo.get(s.repoKey);
      if (list) list.push(s);
      else byRepo.set(s.repoKey, [s]);
    }
    return (await mapLimit([...byRepo], CONCURRENCY, ([repoKey, list]) => this.repo(repoKey, list, since, freshCi))).flat();
  }

  private async repo(repoKey: string, spans: WorkSpan[], since: number, freshCi: boolean): Promise<WorkDay[]> {
    const dir = spans[spans.length - 1]?.cwd ?? "";
    const main = await this.mainRef(dir);
    if (!main) return [];
    const after = `--since=${new Date(since).toISOString()}`;
    // Without --no-renames git compares file contents to find renames: 40 times slower on a large repository, past the time limit.
    const log = await this.git(dir, ["log", main, "--no-merges", "--no-renames", after, LOG_FORMAT, "--name-only"]);
    if (log === undefined) return [];
    const head = await this.greenHead(repoKey, freshCi);
    let green: Set<string> | undefined;
    if (head !== undefined) {
      const list = await this.git(dir, ["rev-list", head, after]);
      green = list === undefined ? undefined : new Set(list.split("\n").map((l) => l.trim()).filter((l) => HASH.test(l)));
    }
    return countWork(repoKey, parseWorkLog(log), spans, green);
  }

  private async mainRef(dir: string): Promise<string | undefined> {
    for (const ref of MAIN_REFS) {
      const ok = await this.git(dir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      if (ok !== undefined && ok.trim() !== "") return ref;
    }
    return undefined;
  }

  /** The head of the newest successful `ci` run on main of a GitHub repository; undefined when unknown. */
  private async greenHead(repoKey: string, fresh: boolean): Promise<string | undefined> {
    const repo = githubRepoOf(repoKey);
    if (!repo) return undefined;
    const cached = this.ci.get(repoKey);
    if (cached && this.now() - cached.at < CI_TTL_MS) return cached.head;
    let asked = this.asking.get(repoKey);
    if (!asked) {
      asked = this.askGreenHead(repoKey, repo).finally(() => this.asking.delete(repoKey));
      this.asking.set(repoKey, asked);
    }
    return cached && !fresh ? cached.head : asked;
  }

  /** Asks GitHub for it and keeps the answer; never rejects. */
  private async askGreenHead(repoKey: string, repo: string): Promise<string | undefined> {
    let head: string | undefined;
    try {
      const out = await this.gh(["run", "list", "-R", repo, "--branch", "main", "--workflow", "ci", "--status", "success", "--limit", "1", "--json", "headSha"]);
      const sha = (JSON.parse(out) as { headSha?: unknown }[])[0]?.headSha;
      head = typeof sha === "string" && HASH.test(sha) ? sha : undefined;
    } catch {
      head = undefined;
    }
    this.ci.set(repoKey, { at: this.now(), head });
    return head;
  }
}
