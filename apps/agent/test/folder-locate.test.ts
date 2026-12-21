import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { locateFolder, validFolderName } from "../src/attachments/folder-locate.ts";

let home: string;
const anywhere = () => true;

function folder(path: string, files: string[]): string {
  const dir = join(home, path);
  mkdirSync(dir, { recursive: true });
  for (const f of files) writeFileSync(join(dir, f), "");
  return dir;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "folder-locate-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("locateFolder", () => {
  it("finds the dropped folder under home by its name and entries", async () => {
    const dir = folder("Downloads/QT Tuyen dung", ["a.doc", "b.xls"]);
    expect(await locateFolder("QT Tuyen dung", ["a.doc", "b.xls"], { mayEnter: anywhere, home })).toBe(dir);
  });

  it("tells folders of the same name apart by what they hold", async () => {
    folder("Desktop/report", ["old.txt"]);
    const dir = folder("Downloads/report", ["new.txt"]);
    expect(await locateFolder("report", ["new.txt"], { mayEnter: anywhere, home })).toBe(dir);
  });

  it("answers nothing when no folder of that name holds the entries", async () => {
    folder("Downloads/report", ["old.txt"]);
    expect(await locateFolder("report", ["new.txt"], { mayEnter: anywhere, home })).toBe("");
    expect(await locateFolder("missing", [], { mayEnter: anywhere, home })).toBe("");
  });

  it("never walks into a folder tunelo may not enter", async () => {
    folder("Protected/report", ["a.txt"]);
    const mayEnter = (p: string) => !p.includes("Protected");
    expect(await locateFolder("report", ["a.txt"], { mayEnter, home })).toBe("");
  });

  it("takes a folder Spotlight found that may not be opened, when no opened one matches", async () => {
    const protectedDir = join(home, "Downloads", "report");
    const mayEnter = (p: string) => !p.startsWith(join(home, "Downloads"));
    const spotlight = async () => [protectedDir];
    expect(await locateFolder("report", ["a.txt"], { mayEnter, home, spotlight })).toBe(protectedDir);
  });

  it("prefers a Spotlight folder that holds the entries over one that does not", async () => {
    const wrong = folder("A/report", ["x"]);
    const right = folder("B/report", ["a.txt"]);
    const spotlight = async () => [wrong, right];
    expect(await locateFolder("report", ["a.txt"], { mayEnter: anywhere, home, spotlight })).toBe(right);
  });

  it("refuses names that are not one path segment", async () => {
    expect(validFolderName("a/b")).toBe(false);
    expect(validFolderName("..")).toBe(false);
    expect(validFolderName("")).toBe(false);
    expect(validFolderName("QT Tuyen dung")).toBe(true);
    expect(await locateFolder("../etc", [], { mayEnter: anywhere, home })).toBe("");
  });
});
