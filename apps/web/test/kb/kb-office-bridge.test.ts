// The bridge to the Office editor reads only what the editor's own frame
// sends from the editor's own origin, and writes only to that origin.
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectEditor, editorFrameUrl, EditorTimeout, officeOrigin, readEditorMessage, type EditorMessage } from "../../src/kb/kb-office-bridge.ts";

const ORIGIN = "https://office.example";

function frame(): HTMLIFrameElement {
	const element = document.createElement("iframe");
	document.body.append(element);
	return element;
}

function from(source: MessageEventSource | null, origin: string, data: unknown): void {
	window.dispatchEvent(new MessageEvent("message", { data, origin, source }));
}

afterEach(() => {
	document.body.replaceChildren();
	vi.useRealTimers();
});

describe("Office editor bridge", () => {
	it("opens the editor in its embed mode, told who embeds it", () => {
		expect(editorFrameUrl(ORIGIN, "https://chat.example")).toBe("https://office.example/editor?embed=1&embedOrigin=https%3A%2F%2Fchat.example");
	});

	it("takes an https origin only, exactly as configured", () => {
		expect(officeOrigin("https://office.example")).toBe(ORIGIN);
		expect(officeOrigin("")).toBeNull();
		expect(officeOrigin("http://office.example")).toBeNull();
		expect(officeOrigin("https://office.example/editor")).toBeNull();
		expect(officeOrigin("not a url")).toBeNull();
	});

	it("reads the editor's messages and nothing else", () => {
		const blob = new Blob(["x"]);
		expect(readEditorMessage({ type: "document:saved", id: "1", payload: { file: blob, dirty: false } })).toEqual({ type: "document:saved", id: "1", payload: { file: blob, dirty: false } });
		expect(readEditorMessage({ type: "other:thing" })).toBeNull();
		expect(readEditorMessage("document:ready")).toBeNull();
		expect(readEditorMessage({ type: "document:ready", payload: { file: "not a blob", dirty: "yes" } })).toEqual({ type: "document:ready", id: undefined, payload: {} });
	});

	it("ignores a message from another origin, or from another window of the right origin", () => {
		const element = frame();
		const other = frame();
		const seen: EditorMessage[] = [];
		const bridge = connectEditor(element, ORIGIN, (m) => seen.push(m));
		from(element.contentWindow, "https://evil.example", { type: "document:ready" });
		from(other.contentWindow, ORIGIN, { type: "document:ready" });
		from(window, ORIGIN, { type: "document:ready" });
		from(null, ORIGIN, { type: "document:ready" });
		expect(seen).toEqual([]);
		from(element.contentWindow, ORIGIN, { type: "document:ready" });
		expect(seen.map((m) => m.type)).toEqual(["document:ready"]);
		bridge.dispose();
		from(element.contentWindow, ORIGIN, { type: "document:ready" });
		expect(seen).toHaveLength(1);
	});

	it("sends to the editor's exact origin and resolves with the reply of the same id", async () => {
		const element = frame();
		const target = element.contentWindow;
		if (target === null) throw new Error("no frame window");
		const post = vi.spyOn(target, "postMessage").mockImplementation(() => undefined);
		const bridge = connectEditor(element, ORIGIN, () => undefined);
		const reply = bridge.request("document:save");
		expect(post).toHaveBeenCalledTimes(1);
		const [sent, targetOrigin] = post.mock.calls[0] as unknown as [{ id: string; type: string }, string];
		expect(targetOrigin).toBe(ORIGIN);
		expect(sent.type).toBe("document:save");
		// The same reply from elsewhere does not answer it.
		from(element.contentWindow, "https://evil.example", { type: "document:saved", id: sent.id, payload: {} });
		from(element.contentWindow, ORIGIN, { type: "document:saved", id: sent.id, payload: { dirty: false } });
		await expect(reply).resolves.toMatchObject({ type: "document:saved", payload: { dirty: false } });
		bridge.dispose();
	});

	it("gives up on a request the editor never answers", async () => {
		vi.useFakeTimers();
		const element = frame();
		const target = element.contentWindow;
		if (target === null) throw new Error("no frame window");
		vi.spyOn(target, "postMessage").mockImplementation(() => undefined);
		const bridge = connectEditor(element, ORIGIN, () => undefined);
		const reply = bridge.request("document:save", {}, 1000);
		vi.advanceTimersByTime(1001);
		await expect(reply).rejects.toBeInstanceOf(EditorTimeout);
		bridge.dispose();
	});
});
