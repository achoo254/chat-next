// A device's changes to a workspace's files from the Explorer: a text file
// saved, a file or folder made, renamed, put into another folder or moved to
// the trash, a file taken up or sent down in pieces. A path's folder is
// resolved inside the workspace first (paths.ts), then the entry itself is
// looked at with lstat, so a link is renamed or trashed as the link it is. Nothing is replaced
// unless the user said so, a file is replaced whole or not at all, and
// nothing is ever deleted for good.
import { randomBytes } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ErrorCode, ErrorReason } from "@achoo254/chat-proto/remote/remote";
import { AgentError } from "../core/agent-core.ts";
import { OutsideFolderError } from "../safety/session-files.ts";
import type { Trash } from "../safety/trash.ts";
import { FILE_LIMITS, readAll, revisionOf } from "./files.ts";
import { type IsSensitive, isSecretName, relParts, resolveInside, secretFileError } from "./paths.ts";

const MIB = 1024 * 1024;

export const TRANSFER_LIMITS = {
  /** The largest file a device sends up or takes down. */
  fileBytes: 100 * MIB,
  pieceBytes: 512 * 1024,
};

export type WriteGuards = { isSensitive: IsSensitive; holdsSensitive: IsSensitive };
export type FileWritten = { size: number; mtime: number; revision: string };
export type FileData = { data: Uint8Array; size: number; revision: string };

const invalid = (message: string, reason: ErrorReason, subject = "") => new AgentError(ErrorCode.INVALID, message, { reason, subject });
const exists = (name: string) => invalid("the name is taken", ErrorReason.WORKSPACE_FILE_EXISTS, name);
const changed = () => invalid("the file changed meanwhile", ErrorReason.WORKSPACE_FILE_CHANGED);
const tooLarge = (name: string) => invalid("the file is too large", ErrorReason.ATTACHMENT_TOO_LARGE, name);
const notRegular = () => invalid("not a regular file", ErrorReason.UNSPECIFIED);

/** Names Windows keeps for devices, whatever their extension. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/** Refuses a new name no file system takes, one that shows as nothing or as another, and a secret one. */
export function assertNewName(name: string, platform: NodeJS.Platform = process.platform): void {
  const windowsBad = platform === "win32" && (/[<>:"|?*]/.test(name) || /[. ]$/.test(name) || WINDOWS_DEVICE.test(name));
  if (name.trim() === "" || name === "." || name === ".." || /[/\\\p{Cc}]/u.test(name) || Buffer.byteLength(name) > 255 || windowsBad) {
    throw invalid("not a usable name", ErrorReason.NAME_INVALID);
  }
  if (isSecretName(name)) throw secretFileError();
}

type Place = { full: string; parent: string; name: string };

/** Where the entry `rel` is (or would be): its folder resolved inside the workspace, the entry itself not followed. */
async function placeOf(root: string, rel: string, guards: WriteGuards): Promise<Place> {
  const parts = relParts(rel);
  const name = parts.at(-1);
  if (name === undefined) throw new OutsideFolderError(); // the workspace's own folder
  const { real: parent } = await resolveInside(root, parts.slice(0, -1).join("/"), guards.isSensitive);
  const full = join(parent, name);
  if (isSecretName(name) || guards.isSensitive(full)) throw secretFileError();
  return { full, parent, name };
}

/** The entry at `path`; undefined when there is none. */
async function entryAt(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true });
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return undefined;
    throw err;
  }
}

const NEW_FILE_MODE = 0o644;

/** Puts `fill`'s file in place of `target` in one step (made beside it, then renamed over it). */
async function replaceFile(parent: string, target: string, mode: number, fill: (temp: string) => Promise<void>, beforeSwap?: () => Promise<void>): Promise<void> {
  const temp = join(parent, `.tunelo-${randomBytes(8).toString("hex")}.tmp`);
  try {
    await fill(temp);
    await chmod(temp, mode);
    await beforeSwap?.();
    await rename(temp, target);
  } catch (err) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw err;
  }
}

const readFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/** The text file at `real` as it is now; refuses what a preview would not show as text. */
async function currentText(real: string): Promise<{ bytes: Uint8Array; mode: number }> {
  const fh = await open(real, readFlags);
  try {
    const info = await fh.stat();
    if (!info.isFile()) throw notRegular();
    // Another name of the file may be a secret one elsewhere (files.ts).
    if (info.nlink > 1) throw secretFileError();
    // Too large or no text any more: not the file the device edited.
    if (info.size > FILE_LIMITS.textBytes) throw changed();
    return { bytes: await readAll(fh, info.size), mode: info.mode & 0o777 };
  } finally {
    await fh.close();
  }
}

export async function writeText(root: string, req: { path: string; text: string; baseRevision: string; overwrite: boolean }, guards: WriteGuards): Promise<FileWritten> {
  const { parts, real } = await resolveInside(root, req.path, guards.isSensitive);
  const now = await currentText(real);
  const text = Buffer.from(req.text, "utf8");
  // A device never sees a byte order mark: it stays as the file had it.
  const marked = Buffer.from(now.bytes.subarray(0, 3)).equals(BOM) && !text.subarray(0, 3).equals(BOM);
  const bytes = marked ? Buffer.concat([BOM, text]) : text;
  if (bytes.length > FILE_LIMITS.textBytes) throw tooLarge(parts.at(-1) ?? "");
  const revision = revisionOf(bytes);
  // The same text already there: a save whose answer never reached the device, sent again.
  const unchanged = (disk: Uint8Array) => req.overwrite || [req.baseRevision, revision].includes(revisionOf(disk));
  if (!unchanged(now.bytes)) throw changed();
  await replaceFile(
    join(real, ".."),
    real,
    now.mode,
    (temp) => writeFile(temp, bytes, { flag: "wx", mode: 0o600 }),
    async () => {
      // An AI of the machine may have saved the file since it was read above.
      if (!unchanged((await currentText(real)).bytes)) throw changed();
    },
  );
  const info = await lstat(real);
  return { size: info.size, mtime: Math.floor(info.mtimeMs), revision };
}

export async function createEntry(root: string, rel: string, dir: boolean, guards: WriteGuards): Promise<void> {
  assertNewName(relParts(rel).at(-1) ?? "");
  const { full, name } = await placeOf(root, rel, guards);
  try {
    if (dir) await mkdir(full);
    else await writeFile(full, "", { flag: "wx", mode: NEW_FILE_MODE });
  } catch (err) {
    if ((err as { code?: unknown }).code === "EEXIST") throw exists(name);
    throw err;
  }
}

export async function renameEntry(root: string, rel: string, name: string, guards: WriteGuards): Promise<void> {
  assertNewName(name);
  const from = await placeOf(root, rel, guards);
  await relocate(from, from.parent, name, guards);
}

/** Puts the entry `rel` into the folder `toDir` ("" is the workspace's own) under the name it has. */
export async function moveEntry(root: string, rel: string, toDir: string, guards: WriteGuards): Promise<void> {
  const from = await placeOf(root, rel, guards);
  const { real: parent } = await resolveInside(root, toDir, guards.isSensitive);
  const source = await lstat(from.full, { bigint: true });
  // By identity, not by path: a link or another spelling may lead into the entry too.
  for (let dir = parent; ; dir = dirname(dir)) {
    const at = await lstat(dir, { bigint: true });
    if (at.dev === source.dev && at.ino === source.ino) throw invalid("a folder cannot go into itself", ErrorReason.UNSPECIFIED);
    if (dir === root || dir === dirname(dir)) break;
  }
  await relocate(from, parent, from.name, guards);
}

/** Gives the entry at `from` the place `parent`/`name`, never over another one. */
async function relocate(from: Place, parent: string, name: string, guards: WriteGuards): Promise<void> {
  if (guards.holdsSensitive(from.full)) throw secretFileError();
  const source = await lstat(from.full, { bigint: true });
  const to = join(parent, name);
  if (guards.isSensitive(to)) throw secretFileError();
  const taken = await entryAt(to);
  // The same entry under another spelling (File.ts → file.ts where the file system ignores case) is free to take.
  const respelled = parent === from.parent && taken !== undefined && taken.dev === source.dev && taken.ino === source.ino && from.name.normalize("NFC").toLowerCase() === name.normalize("NFC").toLowerCase();
  if (taken && !respelled) throw exists(name);
  await rename(from.full, to);
}

export async function deleteEntry(root: string, rel: string, trash: Trash, guards: WriteGuards): Promise<void> {
  const { full } = await placeOf(root, rel, guards);
  if (guards.holdsSensitive(full)) throw secretFileError();
  await lstat(full); // gone already: said as such
  try {
    await trash([full]);
  } catch {
    throw invalid("the trash did not take the entry", ErrorReason.TRASH_UNAVAILABLE);
  }
}

/** Where an upload goes, refused when it may not go there. */
export async function uploadTarget(root: string, rel: string, overwrite: boolean, guards: WriteGuards): Promise<Place & { mode: number; replaces: boolean }> {
  assertNewName(relParts(rel).at(-1) ?? "");
  const place = await placeOf(root, rel, guards);
  const taken = await entryAt(place.full);
  if (!taken) return { ...place, mode: NEW_FILE_MODE, replaces: false };
  if (!overwrite || !taken.isFile() || taken.nlink > 1n) throw exists(place.name);
  return { ...place, mode: Number(taken.mode) & 0o777, replaces: true };
}

/** Puts a whole upload (a file of the agent's own) at `rel`. */
export async function placeUpload(root: string, file: string, rel: string, overwrite: boolean, guards: WriteGuards): Promise<void> {
  const target = await uploadTarget(root, rel, overwrite, guards);
  if (target.replaces) return replaceFile(target.parent, target.full, target.mode, (temp) => copyFile(file, temp, constants.COPYFILE_EXCL));
  try {
    await copyFile(file, target.full, constants.COPYFILE_EXCL);
  } catch (err) {
    // Made by something else since it was looked at: not ours to touch.
    if ((err as { code?: unknown }).code === "EEXIST") throw exists(target.name);
    await rm(target.full, { force: true }).catch(() => undefined);
    throw err;
  }
  await chmod(target.full, target.mode);
}

/** One piece of a regular file; every piece must come from the same file as the first. */
export async function readFilePiece(root: string, req: { path: string; offset: number; length: number; revision: string }, isSensitive: IsSensitive): Promise<FileData> {
  const { parts, real } = await resolveInside(root, req.path, isSensitive);
  const fh = await open(real, readFlags);
  try {
    const info = await fh.stat({ bigint: true });
    if (!info.isFile()) throw notRegular();
    if (info.nlink > 1n) throw secretFileError();
    if (info.size > BigInt(TRANSFER_LIMITS.fileBytes)) throw tooLarge(parts.at(-1) ?? "");
    const revision = `${info.ino}-${info.size}-${info.mtimeNs}`;
    if (req.revision !== "" && req.revision !== revision) throw changed();
    const size = Number(info.size);
    if (!Number.isSafeInteger(req.offset) || req.offset < 0 || req.offset > size) throw invalid("no such part of the file", ErrorReason.UNSPECIFIED);
    const want = Math.min(req.length || TRANSFER_LIMITS.pieceBytes, TRANSFER_LIMITS.pieceBytes, size - req.offset);
    const buf = Buffer.alloc(want);
    let at = 0;
    while (at < want) {
      const { bytesRead } = await fh.read(buf, at, want - at, req.offset + at);
      // Cut short while it was read.
      if (bytesRead === 0) throw changed();
      at += bytesRead;
    }
    return { data: buf, size, revision };
  } finally {
    await fh.close();
  }
}
