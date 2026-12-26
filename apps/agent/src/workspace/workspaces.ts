// A workspace's files and git for devices (the right panel): a workspace is
// one of the machine's projects, named by its id, and every request works in
// that project's real folder only. A device never names a folder. git works
// only where the workspace is its repository's top folder. git writes of one
// workspace go one at a time (the lock is let go however git ends) and are
// written to the consent log (what was done and how many files, never a
// path, a file's content or a commit message). Watching a workspace runs
// only while some device does.
import { mkdirSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { ErrorCode, ErrorReason } from "@achoo254/chat-proto/remote/remote";
import { Uploads } from "../attachments/uploads.ts";
import { AgentError } from "../core/agent-core.ts";
import type { AuditAction, AuditLog } from "../safety/audit-log.ts";
import { type Trash, systemTrash } from "../safety/trash.ts";
import type { GitFileChange } from "../threads/git-changes.ts";
import { type ContentQuery, type ContentResult, type DirPage, type DirPageRequest, type FilePreview, findContents, findNames, gitPlace, listDirPage, readFilePreview } from "./files.ts";
import { type GitRunner, gitError, gitRunner, rawGitStderr } from "./git-run.ts";
import { GitFailureMemory } from "../advisor/git-failure-memory.ts";
import * as ops from "./git-ops.ts";
import { type WorkspaceStatus, readStatus, statusFingerprint } from "./git-status.ts";
import { type IsSensitive, isSecretPath } from "./paths.ts";
import { type FileData, type FileWritten, TRANSFER_LIMITS, type WriteGuards, createEntry, deleteEntry, moveEntry, placeUpload, readFilePiece, renameEntry, uploadTarget, writeText } from "./file-writes.ts";
import { type FileWatch, type WatchTimings, type WorkspaceChange, WorkspaceWatcher } from "./watch.ts";

export type WorkspacesOptions = {
  /** The folder of the machine's project `id`; undefined for an unknown id. */
  folderOf: (id: string) => string | undefined;
  audit: AuditLog;
  isSensitive: IsSensitive;
  /** A sensitive folder lies in this one (or is it): it is never renamed or deleted. */
  holdsSensitive?: IsSensitive;
  /** A folder of the agent's own for files on their way up from a device; without it uploads are refused. */
  uploadsDir?: string;
  /** An absolute folder of the agent's own that stays empty: git's hooks folder (made when missing). */
  hooksDir: string;
  trash?: Trash;
  /** Tests only: more `-c` settings for git (see RunnerOptions.extraConfig). */
  extraGitConfig?: readonly string[];
  /** Tests only: runs between looking at untracked entries and moving them to the trash. */
  beforeTrash?: () => Promise<void>;
  watchTimings?: WatchTimings;
  fileWatch?: FileWatch;
  /** Tests only: the clock of the failures kept for Advisor. */
  now?: () => number;
};

type Watching = { watcher: WorkspaceWatcher; listeners: Set<(change: WorkspaceChange) => void> };

/**
 * When a git write answers the device at the latest: its network commands'
 * timeouts (two by default; a push also fetches when refused, a rebase
 * pulls, pushes and may fetch), one write's, and room to stop. The
 * workspace stays locked until git really ends, which git's own timeouts
 * bound.
 */
const writeDeadlineMs = (networkCommands = 2): number => ops.OPS_LIMITS.networkTimeoutMs * networkCommands + ops.OPS_LIMITS.writeTimeoutMs + 30_000;

export class Workspaces {
  /** What git printed of the failed writes, kept a while for Advisor (git-failure-memory.ts). */
  readonly failures: GitFailureMemory;
  private readonly run: GitRunner;
  private readonly trash: Trash;
  private readonly writing = new Set<string>();
  private readonly watching = new Map<string, Watching>();
  private readonly uploads: Uploads | undefined;
  /** Uploads on their way: where each goes. */
  private readonly targets = new Map<string, { path: string; overwrite: boolean }>();

  constructor(private readonly opts: WorkspacesOptions) {
    mkdirSync(opts.hooksDir, { recursive: true, mode: 0o700 });
    this.run = gitRunner({ hooksDir: opts.hooksDir, ...(opts.extraGitConfig ? { extraConfig: opts.extraGitConfig } : {}) });
    this.trash = opts.trash ?? systemTrash();
    if (opts.uploadsDir !== undefined) {
      this.uploads = new Uploads(opts.uploadsDir, { limits: { fileMaxBytes: TRANSFER_LIMITS.fileBytes, messageMaxBytes: TRANSFER_LIMITS.fileBytes, pieceMaxBytes: TRANSFER_LIMITS.pieceBytes } });
    }
    this.failures = new GitFailureMemory(opts.now ? { now: opts.now } : {});
  }

  /** The workspaces' git runner (safe arguments, no hooks, no repository program): advisor_git reads with it. */
  get runner(): GitRunner {
    return this.run;
  }

  /** The real folder of workspace `id`. */
  async root(id: string): Promise<string> {
    const dir = this.opts.folderOf(id);
    if (dir === undefined) throw new AgentError(ErrorCode.INVALID, "no such workspace", { reason: ErrorReason.PROJECT_NOT_FOUND });
    let real: string;
    try {
      real = await realpath(dir);
    } catch {
      throw new AgentError(ErrorCode.INVALID, "the workspace folder is gone", { reason: ErrorReason.FOLDER_NOT_FOUND });
    }
    if (!(await stat(real)).isDirectory()) throw new AgentError(ErrorCode.INVALID, "the workspace folder is gone", { reason: ErrorReason.FOLDER_NOT_FOUND });
    return real;
  }

  /** Secret names and the machine's sensitive folders, for paths relative to `root`. */
  private sensitive(root: string): ops.SensitiveRel {
    return (rel) => isSecretPath(rel) || this.opts.isSensitive(join(root, rel));
  }

  // --- Explorer (read only) ---

  async dirList(id: string, path: string, req: DirPageRequest): Promise<DirPage> {
    return listDirPage(this.run, await this.root(id), path, req, this.opts.isSensitive);
  }

  async fileRead(id: string, path: string): Promise<FilePreview> {
    return readFilePreview(await this.root(id), path, this.opts.isSensitive);
  }

  async findNames(id: string, query: string, limit: number): Promise<{ paths: string[]; truncated: boolean }> {
    return findNames(this.run, await this.root(id), query, limit, this.opts.isSensitive);
  }

  async findContents(id: string, q: ContentQuery): Promise<ContentResult> {
    return findContents(this.run, await this.root(id), q, this.opts.isSensitive);
  }

  // --- Explorer (changes) ---

  private get guards(): WriteGuards {
    return { isSensitive: this.opts.isSensitive, holdsSensitive: this.opts.holdsSensitive ?? (() => false) };
  }

  async fileWrite(id: string, req: { path: string; text: string; baseRevision: string; overwrite: boolean }, device: string): Promise<FileWritten> {
    const root = await this.root(id);
    const done = await writeText(root, req, this.guards);
    this.audit(device, "file_write", root, id, "");
    return done;
  }

  async entryCreate(id: string, path: string, dir: boolean, device: string): Promise<void> {
    const root = await this.root(id);
    await createEntry(root, path, dir, this.guards);
    this.audit(device, "file_create", root, id, "");
  }

  async entryRename(id: string, path: string, name: string, device: string): Promise<void> {
    const root = await this.root(id);
    await renameEntry(root, path, name, this.guards);
    this.audit(device, "file_rename", root, id, "");
  }

  async entryMove(id: string, path: string, toDir: string, device: string): Promise<void> {
    const root = await this.root(id);
    await moveEntry(root, path, toDir, this.guards);
    this.audit(device, "file_move", root, id, "");
  }

  async entryDelete(id: string, path: string, device: string): Promise<void> {
    const root = await this.root(id);
    await deleteEntry(root, path, this.trash, this.guards);
    this.audit(device, "file_delete", root, id, "");
  }

  async fileDownload(id: string, req: { path: string; offset: number; length: number; revision: string }): Promise<FileData> {
    return readFilePiece(await this.root(id), req, this.opts.isSensitive);
  }

  /**
   * One piece of a file for the workspace. The piece is kept before anything
   * is awaited, so pieces that arrive one after another stay in order; the
   * last one puts the file in place.
   */
  async fileUpload(id: string, p: { uploadId: string; path: string; size: number; overwrite: boolean; offset: number; data: Uint8Array }, device: string): Promise<void> {
    const uploads = this.uploads;
    if (!uploads) throw new AgentError(ErrorCode.INVALID, "this machine takes no uploads", { reason: ErrorReason.UNSUPPORTED_REQUEST });
    let whole: boolean;
    try {
      whole = uploads.put({ uploadId: p.uploadId, threadId: id, name: p.path.split("/").at(-1) ?? "", mimeType: "", size: p.size, offset: p.offset, data: p.data });
    } catch (err) {
      this.targets.delete(p.uploadId);
      throw err;
    }
    if (p.offset === 0) this.targets.set(p.uploadId, { path: p.path, overwrite: p.overwrite });
    const target = this.targets.get(p.uploadId);
    try {
      const root = await this.root(id);
      // Refused at the first piece, before the rest of the file travels.
      if (p.offset === 0 && target) await uploadTarget(root, target.path, target.overwrite, this.guards);
      if (!whole || !target) return;
      const [upload] = uploads.take(id, [p.uploadId]);
      if (!upload) return;
      try {
        await placeUpload(root, upload.file, target.path, target.overwrite, this.guards);
      } finally {
        uploads.discard(upload);
        this.targets.delete(p.uploadId);
      }
      this.audit(device, "file_upload", root, id, "");
    } catch (err) {
      this.fileUploadCancel(p.uploadId);
      throw err;
    }
  }

  fileUploadCancel(uploadId: string): void {
    this.uploads?.cancel(uploadId);
    this.targets.delete(uploadId);
  }

  /**
   * Calls `listener` with the workspace's changes until the returned stop;
   * the watch runs while anyone listens. A listener of a watch that polls
   * hears so at once.
   */
  async watch(id: string, listener: (change: WorkspaceChange) => void): Promise<() => void> {
    const root = await this.root(id);
    let w = this.watching.get(id);
    if (!w) {
      const listeners = new Set<(change: WorkspaceChange) => void>();
      const watcher = new WorkspaceWatcher({
        root,
        emit: (change) => {
          for (const l of listeners) l(change);
        },
        statusKey: () => statusFingerprint(this.run, root),
        ...(this.opts.watchTimings ? { timings: this.opts.watchTimings } : {}),
        ...(this.opts.fileWatch ? { fileWatch: this.opts.fileWatch } : {}),
      });
      w = { watcher, listeners };
      this.watching.set(id, w);
      watcher.start();
    }
    const entry = w;
    entry.listeners.add(listener);
    if (entry.watcher.polling) listener({ dirs: [], overflow: false, git: false, polling: true });
    return () => {
      entry.listeners.delete(listener);
      if (entry.listeners.size === 0 && this.watching.get(id) === entry) {
        entry.watcher.stop();
        this.watching.delete(id);
      }
    };
  }

  /** Workspaces watched now (tests and shutdown). */
  get watched(): number {
    return this.watching.size;
  }

  stop(): void {
    for (const w of this.watching.values()) w.watcher.stop();
    this.watching.clear();
  }

  // --- Source Control ---

  async status(id: string): Promise<WorkspaceStatus> {
    const root = await this.root(id);
    const place = await this.place(root);
    if (place === "none") return { git: false, branch: "", head: "", entries: [], truncated: false };
    if (place === "inside") throw new AgentError(ErrorCode.INVALID, "the workspace is a folder inside a larger repository", { reason: ErrorReason.WORKSPACE_NOT_REPOSITORY_ROOT });
    return this.statusOf(root);
  }

  private statusOf(root: string): Promise<WorkspaceStatus> {
    return readStatus(this.run, root, (abs) => this.opts.isSensitive(abs), (rel) => join(root, rel));
  }

  async diff(id: string, req: { path: string; oldPath: string; source: ops.DiffSource; commit: string; base: string }): Promise<GitFileChange> {
    const root = await this.gitRoot(id);
    return ops.fileDiff(this.run, root, req, this.sensitive(root), this.opts.isSensitive);
  }

  async branches(id: string): Promise<ops.Branches> {
    return ops.branches(this.run, await this.gitRoot(id));
  }

  async log(id: string, ref: string, skip: number, limit: number): Promise<{ commits: ops.LogEntry[]; hasMore: boolean }> {
    return ops.log(this.run, await this.gitRoot(id), ref, skip, limit);
  }

  async branchCompare(id: string, base: string): Promise<ops.BranchCompare> {
    const root = await this.gitRoot(id);
    return ops.branchCompare(this.run, root, base, this.sensitive(root));
  }

  async prUrl(id: string, base: string): Promise<ops.PrLink> {
    return ops.prUrl(this.run, await this.gitRoot(id), base);
  }

  stage(id: string, paths: readonly string[], all: boolean, device: string, confirmSensitive: readonly string[] = []): Promise<WorkspaceStatus> {
    return this.write(id, device, "git_stage", async (root) => {
      await ops.stage(this.run, root, paths, all, this.sensitive(root), confirmSensitive);
      return all ? "all" : `${paths.length} files`;
    });
  }

  unstage(id: string, paths: readonly string[], all: boolean, device: string): Promise<WorkspaceStatus> {
    return this.write(id, device, "git_unstage", async (root) => {
      await ops.unstage(this.run, root, paths, all);
      return all ? "all" : `${paths.length} files`;
    });
  }

  discard(id: string, paths: readonly string[], confirm: boolean, device: string): Promise<WorkspaceStatus> {
    if (!confirm) return Promise.reject(new AgentError(ErrorCode.NEEDS_CONSENT, "discarding needs the user's confirmation", { reason: ErrorReason.DISCARD_NOT_CONFIRMED }));
    return this.write(id, device, "git_discard", async (root) => {
      const done = await ops.discard(this.run, root, paths, this.trash, this.opts.beforeTrash);
      return `restored ${done.restored}, trashed ${done.trashed}`;
    });
  }

  async commit(id: string, message: string, device: string, opts: ops.CommitOptions = {}): Promise<ops.LogEntry> {
    let made: ops.LogEntry | undefined;
    await this.write(id, device, "git_commit", async (root) => {
      made = await ops.commit(this.run, root, message, this.sensitive(root), opts);
      return "";
    });
    if (!made) throw gitError(ErrorReason.GIT_FAILED, "the new commit cannot be read");
    return made;
  }

  /** What is staged, for an AI to write the commit message from; secret files by name only. Reads only. */
  async stagedChanges(id: string): Promise<ops.StagedChanges> {
    const root = await this.gitRoot(id);
    return ops.stagedChanges(this.run, root, this.sensitive(root));
  }

  checkout(id: string, branch: string, device: string): Promise<WorkspaceStatus> {
    return this.write(id, device, "git_checkout", (root) => ops.checkout(this.run, root, branch).then(() => ""));
  }

  branchCreate(id: string, name: string, startPoint: string, checkout: boolean, device: string): Promise<WorkspaceStatus> {
    return this.write(id, device, "git_branch_create", (root) => ops.branchCreate(this.run, root, name, startPoint, checkout).then(() => ""));
  }

  /** A fetch changes no file of the workspace, only what git knows of the remote: not logged. */
  fetch(id: string): Promise<WorkspaceStatus> {
    return this.write(id, "", undefined, (root) => ops.fetch(this.run, root).then(() => ""), 2, "git_fetch");
  }

  /** A pull or push stopped because the branches diverged is refused with GIT_DIVERGED (after a fetch), so the device can offer a rebase. */
  pull(id: string, device: string): Promise<WorkspaceStatus> {
    return this.write(id, device, "git_pull", (root) => ops.divergedOr(this.run, root, "pull", () => ops.pull(this.run, root)).then(() => ""));
  }

  push(id: string, device: string): Promise<WorkspaceStatus> {
    return this.write(id, device, "git_push", (root) => ops.divergedOr(this.run, root, "push", () => ops.push(this.run, root)).then(() => ""), 4);
  }

  /** The rebase is logged as soon as the branch moved, then the push as its own entry: a failing push still leaves the rebase in the log. */
  rebase(id: string, push: boolean, device: string): Promise<WorkspaceStatus> {
    return this.write(
      id,
      device,
      undefined,
      async (root) => {
        await ops.rebase(this.run, root);
        this.audit(device, "git_rebase", root, id, "");
        if (!push) return "";
        await ops.divergedOr(this.run, root, "push", () => ops.push(this.run, root));
        this.audit(device, "git_push", root, id, "");
        return "";
      },
      5,
      "git_rebase",
    );
  }

  private audit(device: string, action: AuditAction, root: string, id: string, count: string): void {
    this.opts.audit.write({ device, action, path: root, detail: count === "" ? `workspace ${id}` : `workspace ${id}: ${count}` });
  }

  private place(root: string): Promise<"top" | "inside" | "none"> {
    return gitPlace(this.run, root);
  }

  /** The workspace's folder, which must be its repository's top folder. */
  private async gitRoot(id: string): Promise<string> {
    const root = await this.root(id);
    const place = await this.place(root);
    if (place === "none") throw new AgentError(ErrorCode.INVALID, "not a git work tree", { reason: ErrorReason.NOT_A_GIT_REPOSITORY });
    if (place === "inside") throw new AgentError(ErrorCode.INVALID, "the workspace is a folder inside a larger repository", { reason: ErrorReason.WORKSPACE_NOT_REPOSITORY_ROOT });
    return root;
  }

  /**
   * One git write of the workspace at a time, logged once git did it (with
   * what `fn` says of it), then the status after it. The device hears back
   * at the latest at the write deadline, but the lock goes only when git
   * ends (its own timeouts bound that): no second write runs beside a slow
   * one.
   */
  private async write(
    id: string,
    device: string,
    action: AuditAction | undefined,
    fn: (root: string) => Promise<string>,
    networkCommands = 2,
    /** What a failure is kept as, for a write not logged as one action. */
    failedAs: string = action ?? "git",
  ): Promise<WorkspaceStatus> {
    // Taken before anything is awaited: the first request in is the one that runs.
    if (this.writing.has(id)) throw new AgentError(ErrorCode.INVALID, "another git command of this workspace is running", { reason: ErrorReason.GIT_BUSY });
    this.writing.add(id);
    let root: string;
    try {
      root = await this.gitRoot(id);
    } catch (err) {
      this.writing.delete(id);
      throw err;
    }
    const at = root;
    // Logged when git is done, even after the device was answered; the workspace is free only then.
    const work = fn(at)
      .then((count) => {
        if (action) this.audit(device, action, at, id, count);
      })
      .finally(() => this.writing.delete(id));
    work.catch(() => undefined);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, fail) => {
      deadline = setTimeout(() => fail(gitError(ErrorReason.GIT_FAILED, "git took too long", "timeout")), writeDeadlineMs(networkCommands));
      deadline.unref?.();
    });
    try {
      await Promise.race([work, expired]);
    } catch (err) {
      throw this.remember(err, id, at, failedAs);
    } finally {
      clearTimeout(deadline);
    }
    return this.statusOf(root);
  }

  /**
   * A failed write: what git printed of it (or, when it printed nothing, the
   * refusal's own words) is kept for Advisor, and the error the device gets
   * names it by a failure id.
   */
  private remember(err: unknown, id: string, root: string, action: string): unknown {
    if (!(err instanceof AgentError)) return err;
    const raw = rawGitStderr(err);
    const output = raw ?? [err.message, err.subject].filter((s) => s !== "").join(": ");
    err.failureId = this.failures.record({ workspaceId: id, root, action, output });
    return err;
  }
}
