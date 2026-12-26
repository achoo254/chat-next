// Changing a workspace's files from the panel, against the fake machine over
// the real end-to-end link: making, editing, renaming and deleting, a save
// onto a file that changed meanwhile, moving to another folder, drafts that outlive the drawer, files
// up and down with progress, a taken name; and a machine that is too old.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ErrorReason } from "@achoo254/chat-proto/remote/remote";
import { generateKeyPair } from "@achoo254/chat-remote-protocol";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../src/i18n/i18n.tsx";
import { viMachines } from "../../src/machines/copy-vi.ts";
import { MachineLink } from "../../src/machines/link/machine-link.ts";
import { draftOf, draftsOf, fileText, isDirty } from "../../src/machines/workspace/drafts.ts";
import { viPanel as p } from "../../src/machines/workspace/panel-copy-vi.ts";
import { DEFAULT_PREFS, type PanelPrefs } from "../../src/machines/workspace/panel-prefs.ts";
import { indentOf } from "../../src/machines/workspace/viewer/text-editor.tsx";
import WorkspacePanel from "../../src/machines/workspace/workspace-panel.tsx";
import { FakeWorkspace } from "../support/fake-workspace.ts";
import { defaultAnswer, FakeMachine, until } from "./fake-machine.ts";

const { reasons } = viMachines.errors;
const URL_A = "wss://abc.tunnel.hoandat.com";

let ws: FakeWorkspace;
let link: MachineLink;

beforeEach(async () => {
	const machine = await FakeMachine.create();
	const device = await generateKeyPair();
	machine.trusted = [device.publicKey];
	ws = new FakeWorkspace();
	machine.handler = (frame) => ws.handle(frame) ?? defaultAnswer(frame);
	link = new MachineLink({
		device: () => Promise.resolve(device),
		expectedKey: () => machine.keys.publicKey,
		tunnelUrl: () => URL_A,
		refreshTunnel: () => Promise.resolve(URL_A),
		socket: machine.factory,
		timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>), setInterval: () => 0, clearInterval: () => undefined, now: () => Date.now() },
		random: () => 0,
	});
	link.start();
	await until(() => link.snapshot().status.kind === "open", "open");
});

afterEach(() => {
	link.stop();
	vi.restoreAllMocks();
});

function Panel({ writable, movable }: { writable: boolean; movable: boolean }) {
	const [prefs, setPrefs] = useState<PanelPrefs>({ ...DEFAULT_PREFS, open: true, tab: "explorer" });
	return (
		<WorkspacePanel
			link={link}
			workspace={{ id: "pr1", name: "demo-app", dir: "/code/demo-app" }}
			online
			ai="Claude Code"
			writer={undefined}
			writable={writable}
			movable={movable}
			prefs={prefs}
			onPrefs={(change) => setPrefs((x) => ({ ...x, ...change }))}
			onTerminal={undefined}
		/>
	);
}

async function open(writable = true, movable = writable) {
	const view = render(
		<I18nProvider>
			<Panel writable={writable} movable={movable} />
		</I18nProvider>,
	);
	await waitFor(() => expect(row("README.md")).toBeTruthy());
	return view;
}

const tree = () => screen.getByRole("tree", { name: p.explorer.tree });
const row = (name: string) => within(tree()).queryAllByRole("treeitem").find((r) => r.querySelector(".ws-name")?.textContent === name);
const button = (name: string) => screen.getByRole("button", { name });
const sent = (kind: string) => ws.seen.filter((b) => b.case === kind);

/** Runs an entry's action from its menu. */
async function choose(name: string, action: string) {
	await userEvent.click(button(p.files.actions(name)));
	await userEvent.click(await screen.findByRole("menuitem", { name: action }));
}

const editor = (name: string) => screen.findByRole<HTMLTextAreaElement>("textbox", { name: p.editor.label(name) });

const typeAtStart = async (name: string, text: string) => userEvent.type(await editor(name), text, { initialSelectionStart: 0, initialSelectionEnd: 0 });

async function submitName(label: string, name: string, action: string) {
	const dialog = await screen.findByRole("dialog");
	const box = within(dialog).getByRole("textbox", { name: label });
	await userEvent.clear(box);
	await userEvent.type(box, name);
	await userEvent.click(within(dialog).getByRole("button", { name: action }));
	return dialog;
}

describe("making, renaming and deleting", () => {
	it("makes a file in the folder last clicked, opens it to be edited, and saves with the keys", async () => {
		await open();
		await userEvent.click(row("docs") as HTMLElement);
		await waitFor(() => expect(row("guide.md")).toBeTruthy());
		await userEvent.click(button(p.files.inFolder(p.files.newFile, "docs")));
		await submitName(p.files.fileName, "todo.txt", p.files.create);
		await waitFor(() => expect(row("todo.txt")?.getAttribute("aria-level")).toBe("2"));
		const box = await editor("todo.txt");
		await userEvent.type(box, "first");
		expect(screen.getAllByText(p.files.unsaved).length).toBeGreaterThan(0);
		await userEvent.keyboard("{Control>}s{/Control}");
		await waitFor(() => expect(ws.files.get("docs/todo.txt")?.text).toBe("first"));
		await screen.findByText(p.editor.saved);
		await userEvent.click(button(p.editor.done));
		await waitFor(() => expect(screen.queryByRole("textbox", { name: p.editor.label("todo.txt") })).toBeNull());
		expect(screen.getByRole("region", { name: "docs/todo.txt" }).textContent).toContain("first");
	});

	it("keeps the name dialog open and says why when the name is taken", async () => {
		await open();
		await userEvent.click(button(p.files.newFolder));
		const dialog = await submitName(p.files.folderName, "docs", p.files.create);
		expect((await within(dialog).findByRole("alert")).textContent).toBe(reasons.fileExists("docs"));
	});

	it("renames with F2, and the open file and its unsaved text follow", async () => {
		await open();
		await choose("package.json", p.files.edit);
		await typeAtStart("package.json", "x");
		const at = row("package.json") as HTMLElement;
		act(() => at.focus());
		await userEvent.keyboard("{F2}");
		await submitName(p.files.newName, "manifest.json", p.files.rename);
		await waitFor(() => expect(row("manifest.json")).toBeTruthy());
		expect(row("package.json")).toBeUndefined();
		expect((await editor("manifest.json")).value.startsWith("x{")).toBe(true);
	});

	it("deletes only after the confirmation, and closes the deleted file", async () => {
		await open();
		await userEvent.click(row("README.md") as HTMLElement);
		await screen.findByRole("region", { name: "README.md" });
		act(() => row("README.md")?.focus());
		await userEvent.keyboard("{Delete}");
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText(p.files.removeFile)).toBeTruthy();
		expect(sent("wsEntryDelete")).toHaveLength(0);
		await userEvent.click(within(dialog).getByRole("button", { name: p.files.remove }));
		await waitFor(() => expect(row("README.md")).toBeUndefined());
		expect(screen.queryByRole("region", { name: "README.md" })).toBeNull();
	});

	it("opens an entry's menu on a right click; Esc closes it, not the drawer, and the focus goes back", async () => {
		await open();
		await userEvent.click(row("README.md") as HTMLElement);
		await screen.findByRole("region", { name: "README.md" });
		fireEvent.contextMenu(row("docs") as HTMLElement);
		const items = within(await screen.findByRole("menu")).getAllByRole("menuitem").map((i) => i.textContent);
		expect(items).toEqual([p.files.newFile, p.files.newFolder, p.files.uploadHere, p.files.cut, p.files.rename, p.files.remove]);
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByRole("menu")).toBeNull();
		expect(document.activeElement).toBe(row("docs"));
		expect(screen.getByRole("region", { name: "README.md" })).toBeTruthy();
	});
});

describe("editing", () => {
	it("saves nothing onto a file that changed meanwhile, and lets the user pick a version", async () => {
		await open();
		await choose("README.md", p.files.edit);
		await typeAtStart("README.md", "mine ");
		ws.files.set("README.md", { text: "by the AI\n" });
		await userEvent.click(button(p.editor.save));
		expect(await screen.findByText(p.editor.conflict)).toBeTruthy();
		expect(ws.files.get("README.md")?.text).toBe("by the AI\n");
		await userEvent.click(button(p.editor.overwrite));
		await waitFor(() => expect(ws.files.get("README.md")?.text).toContain("mine # Demo app"));
		expect(screen.queryByText(p.editor.conflict)).toBeNull();

		await typeAtStart("README.md", "again ");
		ws.files.set("README.md", { text: "by the AI, twice\n" });
		await userEvent.click(button(p.editor.save));
		await userEvent.click(await screen.findByRole("button", { name: p.editor.loadNew }));
		await waitFor(async () => expect((await editor("README.md")).value).toBe("by the AI, twice\n"));
	});

	it("keeps an unsaved text when the drawer closes, marks its row, and drops it only when told to", async () => {
		await open();
		await choose("README.md", p.files.edit);
		await typeAtStart("README.md", "kept ");
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByRole("region", { name: "README.md" })).toBeNull();
		expect(row("README.md")?.querySelector(".ws-unsaved")).toBeTruthy();
		const leaving = new Event("beforeunload", { cancelable: true });
		window.dispatchEvent(leaving);
		expect(leaving.defaultPrevented).toBe(true);

		await userEvent.click(row("README.md") as HTMLElement);
		expect((await editor("README.md")).value.startsWith("kept ")).toBe(true);
		await userEvent.click(button(p.editor.discard));
		await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: p.editor.discard }));
		await waitFor(() => expect(row("README.md")?.querySelector(".ws-unsaved")).toBeNull());
		expect(draftsOf(link, "pr1").all.get().size).toBe(0);
		expect(ws.files.get("README.md")?.text?.startsWith("# Demo")).toBe(true);
	});

	it("gives a file its own line ends back", () => {
		const crlf = draftOf("a\r\nb\r\n", "r");
		expect([crlf.text, crlf.mixed, isDirty(crlf)]).toEqual(["a\nb\n", false, false]);
		expect(fileText({ ...crlf, text: "a\nb\nc" })).toBe("a\r\nb\r\nc");
		expect(fileText(draftOf("a\nb", "r"))).toBe("a\nb");
		expect(draftOf("a\r\nb\nc", "r").mixed).toBe(true);
	});

	it("indents as the file does", () => {
		expect([indentOf("a:\n  b: 1\n"), indentOf("f(\n\tx"), indentOf("plain")]).toEqual(["  ", "\t", "\t"]);
	});
});

describe("putting an entry into another folder", () => {
	/** A drag's data as a browser hands it on: the types are there to read, the values only on a drop. */
	const newDrag = () => {
		const data = new Map<string, string>();
		return {
			setData: (type: string, value: string) => data.set(type, value),
			getData: (type: string) => data.get(type) ?? "",
			get types() {
				return [...data.keys()];
			},
			items: [],
			effectAllowed: "",
			dropEffect: "none",
		};
	};
	const el = (name: string) => row(name) as HTMLElement;
	const space = () => tree().parentElement as HTMLElement;
	const moves = () => sent("wsEntryMove").map((b) => (b.case === "wsEntryMove" ? [b.value.path, b.value.toDir] : []));

	it("moves a file dropped on a folder; the open file and its unsaved text follow, and it can be undone", async () => {
		await open();
		await choose("package.json", p.files.edit);
		await typeAtStart("package.json", "x");
		const dataTransfer = newDrag();
		fireEvent.dragStart(el("package.json"), { dataTransfer });
		fireEvent.dragOver(el("docs"), { dataTransfer });
		expect(dataTransfer.dropEffect).toBe("move");
		expect(screen.getByText(p.files.dropMove("package.json", "docs"))).toBeTruthy();
		expect(el("docs").className).toContain("drop");
		fireEvent.drop(el("docs"), { dataTransfer });
		await waitFor(() => expect(el("package.json").getAttribute("aria-level")).toBe("2"));
		expect(moves()).toEqual([["package.json", "docs"]]);
		expect((await editor("package.json")).value.startsWith("x{")).toBe(true);
		expect(screen.getByText("docs/package.json")).toBeTruthy();
		expect(screen.getByText(p.files.moved("package.json", "docs"))).toBeTruthy();
		await userEvent.click(button(p.files.undo));
		await waitFor(() => expect(row("package.json")?.getAttribute("aria-level")).toBe("1"));
		expect(ws.files.has("package.json")).toBe(true);
		expect(screen.queryByRole("button", { name: p.files.undo })).toBeNull();
	});

	it("opens a closed folder held under the pointer, and takes an entry back to the workspace's own folder", async () => {
		await open();
		const dataTransfer = newDrag();
		fireEvent.dragStart(el("README.md"), { dataTransfer });
		fireEvent.dragOver(el("docs"), { dataTransfer });
		await waitFor(() => expect(row("guide.md")).toBeTruthy(), { timeout: 2000 });
		fireEvent.dragEnd(el("README.md"), { dataTransfer });
		expect(moves()).toEqual([]);
		const back = newDrag();
		fireEvent.dragStart(el("guide.md"), { dataTransfer: back });
		fireEvent.dragOver(space(), { dataTransfer: back });
		expect(screen.getByText(p.files.dropMove("guide.md", "demo-app"))).toBeTruthy();
		fireEvent.drop(space(), { dataTransfer: back });
		await waitFor(() => expect(row("guide.md")?.getAttribute("aria-level")).toBe("1"));
		expect(moves()).toEqual([["docs/guide.md", ""]]);
	});

	it("takes no drop where the entry is already, nor a folder into itself", async () => {
		await open();
		await userEvent.click(el("docs"));
		await waitFor(() => expect(row("guide.md")).toBeTruthy());
		for (const [from, to] of [["guide.md", "docs"], ["docs", "guide.md"], ["docs", "docs"], ["docs", "README.md"]] as const) {
			const dataTransfer = newDrag();
			fireEvent.dragStart(el(from), { dataTransfer });
			expect(fireEvent.dragOver(el(to), { dataTransfer }), `${from} → ${to}`).toBe(true);
			fireEvent.drop(el(to), { dataTransfer });
		}
		expect(moves()).toEqual([]);
	});

	it("moves nothing onto a taken name, and says why", async () => {
		ws.files.set("docs/README.md", { text: "other" });
		await open();
		const dataTransfer = newDrag();
		fireEvent.dragStart(el("README.md"), { dataTransfer });
		fireEvent.dragOver(el("docs"), { dataTransfer });
		fireEvent.drop(el("docs"), { dataTransfer });
		expect((await screen.findByRole("alert")).textContent).toBe(p.files.moveTaken("README.md", "docs"));
		expect(ws.files.get("docs/README.md")?.text).toBe("other");
		expect(ws.files.has("README.md")).toBe(true);
	});

	it("cuts and pastes with the keys, and from the menu", async () => {
		await open();
		act(() => el("README.md").focus());
		await userEvent.keyboard("{Control>}x{/Control}");
		expect(screen.getByText(p.files.isCut("README.md"))).toBeTruthy();
		expect(el("README.md").className).toContain("leaving");
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByText(p.files.isCut("README.md"))).toBeNull();
		await choose("README.md", p.files.cut);
		await choose("docs", p.files.moveHere("README.md"));
		await waitFor(() => expect(row("README.md")?.getAttribute("aria-level")).toBe("2"));
		expect(moves()).toEqual([["README.md", "docs"]]);
	});

	it("offers none of it on a machine whose tunelo cannot, and says what to do", async () => {
		await open(true, false);
		expect(el("README.md").getAttribute("draggable")).toBe("false");
		fireEvent.contextMenu(el("README.md"));
		expect(within(await screen.findByRole("menu")).queryByRole("menuitem", { name: p.files.cut })).toBeNull();
		await userEvent.keyboard("{Escape}");
		await userEvent.click(button(p.explorer.more));
		expect(screen.getByText(p.files.moveNeedsUpdate)).toBeTruthy();
	});
});

describe("files up and down", () => {
	const pick = (files: File[]) => {
		const input = document.querySelector<HTMLInputElement>("[data-id=workspace-upload-input]");
		if (input === null) throw new Error("no picker");
		return userEvent.upload(input, files);
	};

	it("uploads in pieces and shows the file once it is there", async () => {
		await open();
		const text = "0123456789".repeat(60_000);
		await userEvent.click(button(p.files.upload));
		await pick([new File([text], "data.txt"), new File([], "empty.txt")]);
		await waitFor(() => expect(row("data.txt")).toBeTruthy());
		await waitFor(() => expect(row("empty.txt")).toBeTruthy());
		expect(ws.files.get("data.txt")?.text).toBe(text);
		expect(sent("wsFileUpload")).toHaveLength(3);
	});

	it("asks before it replaces a file of the same name", async () => {
		await open();
		await userEvent.click(button(p.files.upload));
		await pick([new File(["new"], "README.md")]);
		expect(await screen.findByText(p.files.taken)).toBeTruthy();
		expect(ws.files.get("README.md")?.text).toContain("# Demo app");
		await userEvent.click(button(p.files.replace));
		await waitFor(() => expect(ws.files.get("README.md")?.text).toBe("new"));
	});

	it("takes files dropped on a folder, not whole folders", async () => {
		await open();
		const file = new File(["dropped"], "note.txt");
		const item = (dir: boolean) => ({ kind: "file", webkitGetAsEntry: () => ({ isDirectory: dir }), getAsFile: () => file });
		const dataTransfer = { types: ["Files"], items: [item(false), item(true)], dropEffect: "" };
		fireEvent.dragOver(row("docs") as HTMLElement, { dataTransfer });
		expect(screen.getByText(p.files.drop("docs"))).toBeTruthy();
		fireEvent.drop(row("docs") as HTMLElement, { dataTransfer });
		await waitFor(() => expect(ws.files.get("docs/note.txt")?.text).toBe("dropped"));
		expect(screen.getByText(p.files.noFolders)).toBeTruthy();
	});

	it("downloads a file whole, and says why when it cannot", async () => {
		const blobs: Blob[] = [];
		vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
			blobs.push(blob as Blob);
			return "blob:x";
		});
		const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
		ws.files.set("README.md", { text: "z".repeat(700_000) });
		await open();
		await choose("README.md", p.files.download);
		await waitFor(() => expect(clicked).toHaveBeenCalledTimes(1));
		expect(blobs[0]?.size).toBe(700_000);
		expect(await screen.findByText(p.files.received)).toBeTruthy();

		ws.failures.set("wsFileDownload", { reason: ErrorReason.WORKSPACE_FILE_CHANGED });
		await choose("README.md", p.files.download);
		expect(await screen.findByText(reasons.fileChanged)).toBeTruthy();
	});
});

it("offers no change on a machine whose tunelo does not take them, and says what to do", async () => {
	await open(false);
	expect(screen.queryByRole("button", { name: p.files.newFile })).toBeNull();
	expect(screen.queryByRole("button", { name: p.files.actions("README.md") })).toBeNull();
	await userEvent.click(button(p.explorer.more));
	expect(screen.getByText(p.files.needsUpdate)).toBeTruthy();
	await userEvent.click(row("README.md") as HTMLElement);
	expect(await screen.findByText(p.preview.readOnly)).toBeTruthy();
});
