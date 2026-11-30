// Formatting through the real editor and the real client core: markdown shows as formatting in the message box as
// it is closed, goes out as entities, comes back with the draft and in an edit; code in a message copies on a tap.
import { ChatType } from "@achoo254/chat-proto/chats";
import type { MessageEntity } from "@achoo254/chat-core";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PlainTextBox } from "../src/components/plain-text-box.tsx";
import { draftFormats, keepDraftFormats } from "../src/messaging/ui/draft-formats.ts";
import { ChatFixture } from "./support/fake-chat.ts";
import { boxValue } from "./support/plain-text-box.ts";
import { renderMessaging } from "./support/render-messaging.tsx";

const LONG = { timeout: 8000 };

function Host({ verbatim }: { verbatim?: (value: string) => boolean }) {
	const [{ value, formats }, set] = useState<{ value: string; formats: readonly MessageEntity[] }>({ value: "", formats: [] });
	return (
		<>
			<PlainTextBox
				ariaLabel="Tin nhắn"
				value={value}
				formats={formats}
				verbatim={verbatim}
				onValueChange={(next, _selection, changed = []) => set({ value: next, formats: changed })}
			/>
			<output data-testid="state">{JSON.stringify([value, ...formats.map((f) => [f.type, value.slice(f.offset, f.offset + f.length)])])}</output>
			<button type="button" onClick={() => set({ value: "", formats: [] })}>
				clear
			</button>
			<button type="button" onClick={() => set({ value: "một hai", formats: [{ type: "italic", offset: 4, length: 3 }] })}>
				set
			</button>
			<button type="button" onClick={() => set((now) => ({ ...now, formats: [{ type: "bold", offset: 0, length: 3 }] }))}>
				restyle
			</button>
		</>
	);
}

const field = (): HTMLElement => screen.getByRole("textbox", { name: "Tin nhắn" });
const state = (): unknown => JSON.parse(screen.getByTestId("state").textContent ?? "null");

async function host(props: Parameters<typeof Host>[0] = {}) {
	render(<Host {...props} />);
	await waitFor(() => expect(field().getAttribute("contenteditable")).toBe("true"));
	const user = userEvent.setup();
	await user.click(field());
	return user;
}

describe("a message box with formatting", () => {
	it("turns markdown into formatting as it is closed; what follows is plain, and undo brings the markers back", async () => {
		const user = await host();
		await user.keyboard("chào **bạn** ơi");
		expect(state()).toEqual(["chào bạn ơi", ["bold", "bạn"]]);
		expect(field().querySelector("strong")?.textContent).toBe("bạn");
		await user.keyboard(" `pnpm`!");
		expect(state()).toEqual(["chào bạn ơi pnpm!", ["bold", "bạn"], ["code", "pnpm"]]);
		expect(field().querySelector("code")?.textContent).toBe("pnpm");
	});

	it("undoes the conversion alone", async () => {
		const user = await host();
		await user.keyboard("a **b**");
		expect(state()).toEqual(["a b", ["bold", "b"]]);
		await user.keyboard("{Control>}z{/Control}");
		expect(state()).toEqual(["a **b**"]);
	});

	it("makes a block of several lines, breaks included", async () => {
		const user = await host();
		await user.keyboard("```js{Enter}một{Enter}hai{Enter}```");
		expect(state()).toEqual(["một\nhai", ["pre", "một\nhai"]]);
		expect(field().querySelectorAll("code[data-language=js] br")).toHaveLength(1);
	});

	it("nests formatting", async () => {
		const user = await host();
		await user.keyboard("**một __hai__ ba**");
		expect(state()).toEqual(["một hai ba", ["bold", "một hai ba"], ["italic", "hai"]]);
	});

	it("reads markdown in a paste", async () => {
		const user = await host();
		const paste = (text: string) => fireEvent.paste(field(), { clipboardData: { files: [], types: ["text/plain"], getData: (type: string) => (type === "text/plain" ? text : "") } });
		paste("xem **log**\r\n`a`");
		expect(state()).toEqual(["xem log\na", ["bold", "log"], ["code", "a"]]);
		await user.click(screen.getByRole("button", { name: "clear" }));
		expect(state()).toEqual([""]);
		expect(boxValue(field())).toBe("");
	});

	it("leaves a command as typed", async () => {
		const user = await host({ verbatim: (value) => value.startsWith("/") });
		await user.keyboard("/nho **x** `y`");
		expect(state()).toEqual(["/nho **x** `y`"]);
	});

	it("formats the selection with Telegram's keys", async () => {
		const user = await host();
		await user.keyboard("một{Control>}a{/Control}");
		for (const [keys, type] of [
			["{Control>}b{/Control}", "bold"],
			["{Control>}i{/Control}", "italic"],
			["{Control>}u{/Control}", "underline"],
		] as const) {
			await user.keyboard(keys);
			expect(state()).toEqual(["một", [type, "một"]]);
			await user.keyboard(keys);
			expect(state()).toEqual(["một"]);
		}
	});

	it("shows formatting set from outside, also when only the formatting changes", async () => {
		const user = await host();
		await user.click(screen.getByRole("button", { name: "set" }));
		expect(field().querySelector("em")?.textContent).toBe("hai");
		await user.click(screen.getByRole("button", { name: "restyle" }));
		expect(field().querySelector("em")).toBeNull();
		expect(field().querySelector("strong")?.textContent).toBe("một");
	});
});

describe("the formatting kept with a draft", () => {
	it("belongs to its text", () => {
		const formats: MessageEntity[] = [{ type: "pre", offset: 0, length: 3, language: "go" }];
		keepDraftFormats(1, 2, 0, "một", formats);
		expect(draftFormats(1, 2, 0, "một")).toEqual(formats);
		expect(draftFormats(1, 2, 0, "khác")).toEqual([]);
		expect(draftFormats(1, 2, 3, "một")).toEqual([]);
		window.localStorage.setItem("chat:draft:1:2:0:formats", "{oops");
		expect(draftFormats(1, 2, 0, "một")).toEqual([]);
		keepDraftFormats(1, 2, 0, "", []);
		expect(window.localStorage.getItem("chat:draft:1:2:0:formats")).toBeNull();
	});
});

describe("formatting in a chat", () => {
	let f: ChatFixture;
	let chat: number;
	const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());

	beforeEach(() => {
		f = new ChatFixture();
		const lan = f.addUser("Lan Anh", { username: "lananh" });
		chat = f.createChat(ChatType.GROUP, "Nhóm", [f.selfId, lan]);
		f.send(lan, chat, "Chào cả nhà");
		writeText.mockClear();
	});

	async function open() {
		renderMessaging(f, `/c/${chat}`);
		const log = await screen.findByRole("log", { name: "Tin nhắn" }, LONG);
		await within(log).findByText("Chào cả nhà", {}, LONG);
		const box = await screen.findByRole("textbox", { name: /Tin nhắn tới/ }, LONG);
		await waitFor(() => expect(box.getAttribute("contenteditable")).toBe("true"), LONG);
		return { log, box };
	}

	it("sends what the box shows, and a tap on its code copies it", async () => {
		const { log, box } = await open();
		await userEvent.type(box, "chạy `pnpm test` **ngay**{Enter}");
		const code = await within(log).findByText("pnpm test", { selector: "code" }, LONG);
		expect(code.closest(".bubble")?.querySelector("b")?.textContent).toBe("ngay");
		await waitFor(() => expect(f.sent.map((m) => m.text)).toEqual(["chạy pnpm test ngay"]), LONG);
		expect(boxValue(box)).toBe("");
		// Nothing of what was sent stays with the drafts.
		expect(Object.keys(window.localStorage).filter((key) => key.endsWith(":formats"))).toEqual([]);

		const clipboard = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(writeText);
		act(() => fireEvent.click(code));
		expect(await screen.findByText("Đã sao chép đoạn code", {}, LONG)).toBeTruthy();
		fireEvent.keyDown(code, { key: "Enter" });
		expect(writeText.mock.calls).toEqual([["pnpm test"], ["pnpm test"]]);
		clipboard.mockRestore();
	});

	it("shows a message's formatting when it is edited", async () => {
		const { log, box } = await open();
		await userEvent.type(box, "sửa **tin** này{Enter}");
		await within(log).findByText("tin", { selector: "b" }, LONG);
		await waitFor(() => expect(f.sent).toHaveLength(1), LONG);
		await waitFor(() => expect(log.querySelector(".msg.mine[data-seq]")).not.toBeNull(), LONG);
		await userEvent.click(box);
		await userEvent.keyboard("{ArrowUp}");
		await waitFor(() => expect(box.querySelector("strong")?.textContent).toBe("tin"), LONG);
	});
});
