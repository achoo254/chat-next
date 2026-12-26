// A device's changes to a workspace's files: nothing outside the workspace,
// no secret file and no sensitive folder is ever touched, nothing is replaced
// unasked, a save onto a file that changed meanwhile is refused, deleting only
// moves to the trash, and files go up and down in pieces unchanged.
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ErrorReason } from "@achoo254/chat-proto/remote/remote";
import { describe, expect, it } from "vitest";
import { createSensitiveCheck } from "../src/safety/sensitive-paths.ts";
import { assertNewName, TRANSFER_LIMITS } from "../src/workspace/file-writes.ts";
import type { WorkspacesOptions } from "../src/workspace/workspaces.ts";
import { tempDir } from "./harness.ts";
import { reasonOf, workspaces } from "./support/workspace-fixture.ts";

const posix = process.platform !== "win32";
const DEVICE = "phone";

function setup(extra: Partial<WorkspacesOptions> = {}) {
  const base = tempDir("ws-writes-");
  const dir = join(base, "work");
  const outside = join(base, "outside");
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "OUTSIDE");
  writeFileSync(join(dir, "a.txt"), "one\n");
  return { dir, outside, ...workspaces({ w: dir }, { uploadsDir: join(base, "uploads"), ...extra }) };
}

const save = (path: string, text: string, baseRevision: string, overwrite = false) => ({ path, text, baseRevision, overwrite });

describe("saving a text file", () => {
  it("replaces it whole, keeps its mode and byte order mark, and answers the next revision", async () => {
    const { ws, dir, audit } = setup();
    writeFileSync(join(dir, "run.sh"), "\ufeffecho 1\n");
    if (posix) chmodSync(join(dir, "run.sh"), 0o755);
    const read = await ws.fileRead("w", "run.sh");
    const done = await ws.fileWrite("w", save("run.sh", "echo 2\n", read.revision), DEVICE);
    expect(readFileSync(join(dir, "run.sh"), "utf8")).toBe("\ufeffecho 2\n");
    if (posix) expect(statSync(join(dir, "run.sh")).mode & 0o777).toBe(0o755);
    expect((await ws.fileRead("w", "run.sh")).revision).toBe(done.revision);
    expect(readdirSync(dir).sort()).toEqual(["a.txt", "run.sh", "src"]);
    const [entry] = audit.list();
    expect(entry).toMatchObject({ action: "file_write", device: DEVICE, detail: "workspace w" });
  });

  it("refuses a file that changed since it was read, unless told to overwrite", async () => {
    const { ws, dir } = setup();
    const { revision } = await ws.fileRead("w", "a.txt");
    writeFileSync(join(dir, "a.txt"), "by the AI\n");
    expect((await reasonOf(ws.fileWrite("w", save("a.txt", "mine", revision), DEVICE))).reason).toBe(ErrorReason.WORKSPACE_FILE_CHANGED);
    expect((await reasonOf(ws.fileWrite("w", save("a.txt", "mine", ""), DEVICE))).reason).toBe(ErrorReason.WORKSPACE_FILE_CHANGED);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("by the AI\n");
    await ws.fileWrite("w", save("a.txt", "mine", revision, true), DEVICE);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("mine");
    // Sent again after its answer was lost: the text is there already.
    await ws.fileWrite("w", save("a.txt", "mine", revision), DEVICE);
  });

  it("refuses text over 1 MiB and a file that is gone", async () => {
    const { ws } = setup();
    expect((await reasonOf(ws.fileWrite("w", save("a.txt", "x".repeat(1024 * 1024 + 1), "", true), DEVICE))).reason).toBe(ErrorReason.ATTACHMENT_TOO_LARGE);
    expect((await reasonOf(ws.fileWrite("w", save("gone.txt", "x", "", true), DEVICE))).reason).toBeDefined();
  });
});

describe("making, renaming and deleting", () => {
  it("makes files and folders, never over something", async () => {
    const { ws, dir } = setup();
    await ws.entryCreate("w", "src/new.ts", false, DEVICE);
    await ws.entryCreate("w", "src/lib", true, DEVICE);
    expect(readFileSync(join(dir, "src/new.ts"), "utf8")).toBe("");
    expect(statSync(join(dir, "src/lib")).isDirectory()).toBe(true);
    expect(await reasonOf(ws.entryCreate("w", "a.txt", false, DEVICE))).toMatchObject({ reason: ErrorReason.WORKSPACE_FILE_EXISTS, subject: "a.txt" });
    expect((await reasonOf(ws.entryCreate("w", "src", true, DEVICE))).reason).toBe(ErrorReason.WORKSPACE_FILE_EXISTS);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("one\n");
  });

  it("renames in place, also only the case, and never onto another entry", async () => {
    const { ws, dir } = setup();
    await ws.entryRename("w", "a.txt", "A.txt", DEVICE);
    expect(readdirSync(dir)).toContain("A.txt");
    await ws.entryRename("w", "src", "source", DEVICE);
    expect(readdirSync(dir).sort()).toEqual(["A.txt", "source"]);
    expect((await reasonOf(ws.entryRename("w", "A.txt", "source", DEVICE))).reason).toBe(ErrorReason.WORKSPACE_FILE_EXISTS);
    expect((await reasonOf(ws.entryRename("w", "A.txt", "../x", DEVICE))).reason).toBe(ErrorReason.NAME_INVALID);
  });

  it("puts a file or a whole folder into another folder and back, never over something", async () => {
    const { ws, dir, audit } = setup();
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "src", "b.ts"), "b");
    await ws.entryMove("w", "a.txt", "docs", DEVICE);
    await ws.entryMove("w", "src", "docs", DEVICE);
    expect(readdirSync(dir)).toEqual(["docs"]);
    expect(readFileSync(join(dir, "docs/a.txt"), "utf8")).toBe("one\n");
    expect(readFileSync(join(dir, "docs/src/b.ts"), "utf8")).toBe("b");
    expect(audit.list().map((e) => e.action)).toContain("file_move");
    await ws.entryMove("w", "docs/a.txt", "", DEVICE);
    writeFileSync(join(dir, "docs", "a.txt"), "other");
    expect(await reasonOf(ws.entryMove("w", "a.txt", "docs", DEVICE))).toMatchObject({ reason: ErrorReason.WORKSPACE_FILE_EXISTS, subject: "a.txt" });
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("one\n");
    expect(readFileSync(join(dir, "docs/a.txt"), "utf8")).toBe("other");
    // Where it is already changes nothing; onto a file, and into a folder that is not there.
    await ws.entryMove("w", "a.txt", "", DEVICE);
    await expect(ws.entryMove("w", "docs/src/b.ts", "a.txt", DEVICE)).rejects.toThrow();
    await expect(ws.entryMove("w", "a.txt", "gone", DEVICE)).rejects.toThrow();
    expect(readdirSync(dir).sort()).toEqual(["a.txt", "docs"]);
  });

  it("never puts a folder into itself or a folder it holds, through a link either", async () => {
    const { ws, dir } = setup();
    mkdirSync(join(dir, "src", "deep"));
    if (posix) symlinkSync(join(dir, "src", "deep"), join(dir, "way-in"));
    for (const to of ["src", "src/deep", ...(posix ? ["way-in"] : [])]) await expect(ws.entryMove("w", "src", to, DEVICE), to).rejects.toThrow("into itself");
    expect(existsSync(join(dir, "src", "deep"))).toBe(true);
  });

  it.skipIf(!posix)("moves a link itself, never what it points to, and nothing out through one", async () => {
    const { ws, dir, outside } = setup();
    symlinkSync(outside, join(dir, "link"));
    expect((await reasonOf(ws.entryMove("w", "a.txt", "link", DEVICE))).reason).toBe(ErrorReason.PATH_OUTSIDE_FOLDER);
    expect((await reasonOf(ws.entryMove("w", "a.txt", "../outside", DEVICE))).reason).toBe(ErrorReason.PATH_OUTSIDE_FOLDER);
    await ws.entryMove("w", "link", "src", DEVICE);
    expect(lstatSync(join(dir, "src", "link")).isSymbolicLink()).toBe(true);
    expect(readdirSync(outside)).toEqual(["secret.txt"]);
  });

  it("moves to the trash, and deletes nothing when the trash refuses", async () => {
    const { ws, dir, trashed } = setup();
    await ws.entryDelete("w", "src", DEVICE);
    expect(existsSync(join(dir, "src"))).toBe(false);
    expect(trashed).toHaveLength(1);
    const refusing = setup({ trash: () => Promise.reject(new Error("no trash at /private/place")) });
    expect(await reasonOf(refusing.ws.entryDelete("w", "a.txt", DEVICE))).toMatchObject({ reason: ErrorReason.TRASH_UNAVAILABLE, subject: "" });
    expect(existsSync(join(refusing.dir, "a.txt"))).toBe(true);
  });

  it.skipIf(!posix)("renames and trashes a link itself, never what it points to", async () => {
    const { ws, dir, outside } = setup();
    symlinkSync(outside, join(dir, "link"));
    await ws.entryRename("w", "link", "link2", DEVICE);
    expect(lstatSync(join(dir, "link2")).isSymbolicLink()).toBe(true);
    await ws.entryDelete("w", "link2", DEVICE);
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("OUTSIDE");
  });

  it("takes only names a file system takes", () => {
    for (const bad of ["", " ", ".", "..", "a/b", "a\\b", "a\nb", "a\0", "x".repeat(256)]) expect(() => assertNewName(bad), JSON.stringify(bad)).toThrow();
    for (const bad of ["con", "NUL.txt", "a:b", "a?", "end.", "end "]) expect(() => assertNewName(bad, "win32"), bad).toThrow();
    for (const good of ["a b.txt", "Tệp mới.md", ".gitignore", "console.log"]) expect(() => assertNewName(good, "win32"), good).not.toThrow();
  });
});

describe("what no change may touch", () => {
  const changes = (ws: ReturnType<typeof setup>["ws"], path: string) => [
    () => ws.fileWrite("w", save(path, "x", "", true), DEVICE),
    () => ws.entryCreate("w", path, false, DEVICE),
    () => ws.entryRename("w", path, "renamed", DEVICE),
    () => ws.entryMove("w", path, "src", DEVICE),
    () => ws.entryDelete("w", path, DEVICE),
    () => ws.fileDownload("w", { path, offset: 0, length: 0, revision: "" }),
    () => ws.fileUpload("w", { uploadId: "upload-0001", path, size: 1, overwrite: true, offset: 0, data: new Uint8Array(1) }, DEVICE),
  ];

  it("secret files, whoever names them", async () => {
    const { ws, dir } = setup();
    writeFileSync(join(dir, ".env"), "TOKEN=1");
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git", "config"), "");
    for (const path of [".env", ".git/config"]) for (const p of changes(ws, path)) expect((await reasonOf(p())).reason, path).toBe(ErrorReason.SECRET_FILE);
    expect((await reasonOf(ws.entryRename("w", "a.txt", ".env.local", DEVICE))).reason).toBe(ErrorReason.SECRET_FILE);
    expect((await reasonOf(ws.entryMove("w", "a.txt", ".git", DEVICE))).reason).toBe(ErrorReason.SECRET_FILE);
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("TOKEN=1");
  });

  it("anything outside, and the workspace's own folder", async () => {
    const { ws, dir, outside } = setup();
    if (posix) symlinkSync(outside, join(dir, "out"));
    for (const path of ["../outside/secret.txt", ...(posix ? ["out/secret.txt"] : [])]) for (const p of changes(ws, path)) expect((await reasonOf(p())).reason, path).toBe(ErrorReason.PATH_OUTSIDE_FOLDER);
    expect((await reasonOf(ws.entryDelete("w", "", DEVICE))).reason).toBe(ErrorReason.PATH_OUTSIDE_FOLDER);
    expect((await reasonOf(ws.entryRename("w", "", "x", DEVICE))).reason).toBe(ErrorReason.PATH_OUTSIDE_FOLDER);
    expect((await reasonOf(ws.entryMove("w", "", "src", DEVICE))).reason).toBe(ErrorReason.PATH_OUTSIDE_FOLDER);
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("OUTSIDE");
  });

  it("a folder that holds a sensitive one", async () => {
    const base = tempDir("ws-sensitive-");
    const dir = join(base, "work");
    mkdirSync(join(dir, "conf", "keys"), { recursive: true });
    mkdirSync(join(dir, "src"));
    const check = createSensitiveCheck({ home: base, extra: [join(dir, "conf", "keys")] });
    const { ws } = workspaces({ w: dir }, { isSensitive: check, holdsSensitive: check.holds });
    for (const path of ["conf", "conf/keys"]) {
      expect((await reasonOf(ws.entryRename("w", path, "moved", DEVICE))).reason, path).toBe(ErrorReason.SECRET_FILE);
      expect((await reasonOf(ws.entryMove("w", path, "src", DEVICE))).reason, path).toBe(ErrorReason.SECRET_FILE);
      expect((await reasonOf(ws.entryDelete("w", path, DEVICE))).reason, path).toBe(ErrorReason.SECRET_FILE);
    }
    expect(existsSync(join(dir, "conf", "keys"))).toBe(true);
  });

  it.skipIf(!posix)("a file with another name elsewhere", async () => {
    const { ws, dir } = setup();
    linkSync(join(dir, "a.txt"), join(dir, "b.txt"));
    expect((await reasonOf(ws.fileWrite("w", save("b.txt", "x", "", true), DEVICE))).reason).toBe(ErrorReason.SECRET_FILE);
    expect((await reasonOf(ws.fileDownload("w", { path: "b.txt", offset: 0, length: 0, revision: "" }))).reason).toBe(ErrorReason.SECRET_FILE);
  });
});

describe("files in pieces", () => {
  const bytes = new Uint8Array(1200).map((_, i) => i % 251);
  const piece = (offset: number, end: number, more: Partial<{ path: string; overwrite: boolean; uploadId: string }> = {}) => ({
    uploadId: "upload-1234",
    path: "src/pic.bin",
    size: bytes.length,
    overwrite: false,
    offset,
    data: bytes.subarray(offset, end),
    ...more,
  });

  it("come up in order, also when sent without waiting, and appear only once whole", async () => {
    const { ws, dir, audit } = setup();
    await ws.fileUpload("w", piece(0, 500), DEVICE);
    expect(existsSync(join(dir, "src/pic.bin"))).toBe(false);
    await Promise.all([ws.fileUpload("w", piece(500, 900), DEVICE), ws.fileUpload("w", piece(900, 1200), DEVICE)]);
    expect(new Uint8Array(readFileSync(join(dir, "src/pic.bin")))).toEqual(bytes);
    if (posix) expect(statSync(join(dir, "src/pic.bin")).mode & 0o777).toBe(0o644);
    expect(audit.list()[0]?.action).toBe("file_upload");
    // An empty file is one empty piece.
    await ws.fileUpload("w", { uploadId: "upload-0000", path: "empty", size: 0, overwrite: false, offset: 0, data: new Uint8Array() }, DEVICE);
    expect(statSync(join(dir, "empty")).size).toBe(0);
  });

  it("are refused at the first one when the name is taken, and replace only when told to", async () => {
    const { ws, dir } = setup();
    expect(await reasonOf(ws.fileUpload("w", piece(0, 500, { path: "a.txt" }), DEVICE))).toMatchObject({ reason: ErrorReason.WORKSPACE_FILE_EXISTS, subject: "a.txt" });
    // The upload is gone with the refusal.
    expect((await reasonOf(ws.fileUpload("w", piece(500, 1200), DEVICE))).reason).toBe(ErrorReason.ATTACHMENT_NOT_FOUND);
    await ws.fileUpload("w", piece(0, 1200, { path: "a.txt", overwrite: true }), DEVICE);
    expect(readFileSync(join(dir, "a.txt")).length).toBe(1200);
    // A folder is never replaced.
    expect((await reasonOf(ws.fileUpload("w", piece(0, 1200, { path: "src", overwrite: true }), DEVICE))).reason).toBe(ErrorReason.WORKSPACE_FILE_EXISTS);
  });

  it("never replace a file made while they were on their way", async () => {
    const { ws, dir } = setup();
    await ws.fileUpload("w", piece(0, 500), DEVICE);
    writeFileSync(join(dir, "src/pic.bin"), "by the AI");
    expect((await reasonOf(ws.fileUpload("w", piece(500, 1200), DEVICE))).reason).toBe(ErrorReason.WORKSPACE_FILE_EXISTS);
    expect(readFileSync(join(dir, "src/pic.bin"), "utf8")).toBe("by the AI");
  });

  it("stop when cancelled or too large", async () => {
    const { ws } = setup();
    await ws.fileUpload("w", piece(0, 500), DEVICE);
    ws.fileUploadCancel("upload-1234");
    expect((await reasonOf(ws.fileUpload("w", piece(500, 1200), DEVICE))).reason).toBe(ErrorReason.ATTACHMENT_NOT_FOUND);
    expect((await reasonOf(ws.fileUpload("w", { ...piece(0, 10), size: TRANSFER_LIMITS.fileBytes + 1 }, DEVICE))).reason).toBe(ErrorReason.ATTACHMENT_TOO_LARGE);
  });

  it("go down piece by piece, all from the same file", async () => {
    const { ws, dir } = setup();
    writeFileSync(join(dir, "pic.bin"), bytes);
    const first = await ws.fileDownload("w", { path: "pic.bin", offset: 0, length: 700, revision: "" });
    const rest = await ws.fileDownload("w", { path: "pic.bin", offset: 700, length: 0, revision: first.revision });
    expect(new Uint8Array(Buffer.concat([first.data, rest.data]))).toEqual(bytes);
    expect(first.size).toBe(1200);
    writeFileSync(join(dir, "pic.bin"), "shorter");
    expect((await reasonOf(ws.fileDownload("w", { path: "pic.bin", offset: 700, length: 0, revision: first.revision }))).reason).toBe(ErrorReason.WORKSPACE_FILE_CHANGED);
    expect((await reasonOf(ws.fileDownload("w", { path: "src", offset: 0, length: 0, revision: "" }))).reason).toBeDefined();
  });
});
