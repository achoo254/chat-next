// Useful work on main: commits made while a session ran, those in a green
// `ci` run and never reverted, and those a later `fix` reworked.
import { describe, expect, it } from "vitest";
import { localDay } from "../../src/usage/ledger.ts";
import { LOG_FORMAT, type LogCommit, WorkReader, countWork, parseWorkLog } from "../../src/usage/work.ts";

const H = (n: number) => n.toString(16).padStart(40, "0");
const T0 = Date.parse("2026-11-30T03:00:00.000Z");
const min = 60_000;
const REPO = "github.com/team/app";
const span = { repoKey: REPO, cwd: "/work/app", firstAt: T0, lastAt: T0 + 60 * min };
const commit = (n: number, at: number, extra: Partial<LogCommit> = {}): LogCommit => ({ hash: H(n), at, subject: `feat: ${n}`, reverts: [], files: [`f${n}.ts`], ...extra });

/** What `git log LOG_FORMAT --name-only` prints for `commits`. */
const logOf = (commits: LogCommit[]) =>
  commits.map((c) => `\u001e${c.hash}\u001f${c.at / 1000}\u001f${c.subject}\u001f${c.reverts.map((h) => `This reverts commit ${h}.`).join("\n")}\u001f\n\n${c.files.join("\n")}\n`).join("");

describe("useful work", () => {
  it("reads git's records: hash, time, subject, reverted hashes and files", () => {
    const c = commit(1, T0, { reverts: [H(9)], files: ["a.ts", "b/c.ts"] });
    expect(parseWorkLog(logOf([c]))).toEqual([c]);
    expect(LOG_FORMAT).toContain("%H");
  });

  it("counts commits inside a session (and 10 minutes after), useful unless reverted or outside a green run", () => {
    const commits = [
      commit(1, T0 + 5 * min),
      commit(2, T0 + 65 * min),
      commit(3, T0 + 120 * min), // after the grace: not the AI's
      commit(4, T0 + 30 * min),
      commit(5, T0 + 200 * min, { subject: "Revert", reverts: [H(4)] }),
    ];
    const [day] = countWork(REPO, commits, [span], new Set([H(1), H(4)]));
    expect(day).toEqual({ repoKey: REPO, day: localDay(T0), aiCommits: 3, useful: 1, reverted: 1, reworked: 0, ciChecked: true });
    // Unchecked CI: every commit not reverted is useful.
    expect(countWork(REPO, commits, [span], undefined)[0]).toMatchObject({ useful: 2, ciChecked: false });
  });

  it("marks rework: a fix commit changing one of its files within 72 hours", () => {
    const commits = [commit(1, T0 + 5 * min, { files: ["x.ts"] }), commit(2, T0 + 10 * min, { files: ["y.ts"] }), commit(3, T0 + 71 * 60 * min, { subject: "fix(app): y", files: ["y.ts"] }), commit(4, T0 + 80 * 60 * min, { subject: "fix: x", files: ["x.ts"] })];
    expect(countWork(REPO, commits, [span], undefined)[0]).toMatchObject({ aiCommits: 2, reworked: 1 });
  });

  it("reads main from origin, the green head through gh, and skips what it cannot read", async () => {
    const commits = [commit(1, T0 + 5 * min), commit(2, T0 + 6 * min)];
    const calls: string[][] = [];
    const git = async (_dir: string, args: readonly string[]) => {
      calls.push([...args]);
      if (args[0] === "rev-parse") return args[3] === "origin/HEAD^{commit}" ? "" : `${H(7)}\n`;
      if (args[0] === "log") return logOf(commits);
      if (args[0] === "rev-list") return `${H(1)}\n`;
      return undefined;
    };
    let ghCalls = 0;
    const gh = async (args: readonly string[]) => {
      ghCalls++;
      expect(args).toEqual(expect.arrayContaining(["-R", "team/app", "--workflow", "ci", "--status", "success"]));
      return JSON.stringify([{ headSha: H(8) }]);
    };
    const reader = new WorkReader(git, gh, () => T0);
    const rows = await reader.read([span, { ...span, repoKey: "local:scratch" }], T0 - 7 * 24 * 60 * min);
    expect(rows).toEqual([expect.objectContaining({ repoKey: REPO, aiCommits: 2, useful: 1, ciChecked: true })]);
    expect(calls.find((c) => c[0] === "log")?.[1]).toBe("origin/main");
    await reader.read([span], T0);
    expect(ghCalls).toBe(1);
    // A key is the origin remote as written: an https URL with ".git" and an ssh one name the same GitHub repository.
    for (const repoKey of ["https://github.com/team/app.git", "git@github.com:team/app.git"]) {
      expect((await new WorkReader(git, gh, () => T0).read([{ ...span, repoKey }], T0))[0]).toMatchObject({ ciChecked: true });
    }
    // gh missing: CI unchecked.
    const noGh = new WorkReader(git, async () => Promise.reject(new Error("gh: not found")), () => T0);
    expect((await noGh.read([span], T0))[0]).toMatchObject({ useful: 2, ciChecked: false });
    // Not a git repository: nothing.
    expect(await new WorkReader(async () => undefined, gh, () => T0).read([span], T0)).toEqual([]);
  });
});
