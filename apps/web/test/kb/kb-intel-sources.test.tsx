// «Nguồn tình báo» in Knowledge › Nguồn dữ liệu (ADR 0041) on the real app:
// one list kept on the server, each source with how far it was read or why
// it is not, a switch per chat saved on the server (a chat hidden from AI
// cannot be turned on), and «Máy kéo tin» above it, which lists the chosen
// machine even when it is gone and offers no machine without an Advisor key.
import { ChatType } from "@achoo254/chat-proto/chats";
import { KbIntelSourceState } from "@achoo254/chat-proto/kb";
import { generateKeyPair } from "@achoo254/chat-remote-protocol";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemorySqlFactory } from "../../../../packages/core/test/support/node-sql.ts";
import { App } from "../../src/app.tsx";
import { ChatFixture, fixtureConnector } from "../support/fake-chat.ts";
import { FAKE_NOW, FakeKb } from "../support/fake-kb.ts";
import { routerFetch } from "../support/router-fetch.ts";

const LONG = { timeout: 8000 };

vi.mock("../../src/machines/link/device-keys.ts", () => ({
	deviceKeyStore: () => {
		const key = generateKeyPair();
		return {
			device: () => key,
			renew: () => key,
			seenMachineKey: async () => null,
			rememberMachineKey: async () => undefined,
			forgetMachineKey: async () => undefined,
		};
	},
}));

afterEach(() => {
	window.localStorage.clear();
});

function open(fixture: ChatFixture, kb: FakeKb): void {
	window.localStorage.setItem(`kb:access:${fixture.selfId}`, "rw");
	window.history.replaceState(null, "", "/kb/sources");
	const rpcFetch = routerFetch((router) => {
		fixture.routes(router);
		kb.routes(router);
	});
	render(<App rpcFetch={rpcFetch} messagingConnector={fixtureConnector(fixture, async () => new MemorySqlFactory())} />);
}

function rowOf(region: HTMLElement, name: string): HTMLElement {
	const row = within(region).getByText(name).closest("li");
	if (row === null) throw new Error(`no row ${name}`);
	return row;
}

describe("«Nguồn tình báo»", () => {
	it("shows the server's one list with each source's state, and saves a switch on the server", async () => {
		const fixture = new ChatFixture();
		const kb = new FakeKb();
		kb.selfId = fixture.selfId;
		const cti = fixture.createChat(ChatType.CHANNEL, "CTI Reports", [fixture.selfId], { externalApp: "telegram" });
		const vn = fixture.createChat(ChatType.GROUP, "An ninh mạng VN", [fixture.selfId], { externalApp: "telegram" });
		const err = fixture.createChat(ChatType.GROUP, "Nhóm lỗi", [fixture.selfId], { externalApp: "telegram" });
		kb.intelReader = { machineId: 7n, name: "hoandat-pc", gone: false, chosenAt: BigInt(FAKE_NOW - 600), seenAt: BigInt(FAKE_NOW - 60) };
		kb.intelSources = [
			{ chatId: BigInt(cti), title: "CTI Reports", app: "telegram", state: KbIntelSourceState.OK, started: true, seenSeq: 42n, readAt: BigInt(FAKE_NOW - 120) },
			{ chatId: BigInt(err), title: "Nhóm lỗi", app: "telegram", state: KbIntelSourceState.NO_AI },
		];
		open(fixture, kb);
		const region = await screen.findByRole("region", { name: "Nguồn tình báo" }, LONG);
		await within(region).findByText("CTI Reports", {}, LONG);
		expect(rowOf(region, "CTI Reports").textContent).toContain("Đã đọc tới tin #42");
		expect(rowOf(region, "Nhóm lỗi").textContent).toContain("Máy kéo chưa có AI");
		expect(within(region).getByText(/Máy kéo báo về/)).toBeTruthy();
		// The chosen machine is listed even though the directory has none.
		const picker = within(region).getByRole("combobox", { name: "Máy kéo tin" }) as HTMLSelectElement;
		expect(picker.value).toBe("7");

		const user = userEvent.setup();
		await user.click(within(rowOf(region, "An ninh mạng VN")).getByRole("switch"));
		await waitFor(() => expect(kb.calls).toContain(`intelSource:${vn}:true`), LONG);
		await waitFor(() => expect(rowOf(region, "An ninh mạng VN").textContent).toContain("Chờ máy kéo đọc lần đầu"), LONG);
		await user.click(within(rowOf(region, "CTI Reports")).getByRole("switch"));
		await waitFor(() => expect(kb.calls).toContain(`intelSource:${cti}:false`), LONG);
	});

	it("without a reader says nothing is read, offers no machine without an Advisor key, and a hidden chat cannot be turned on", async () => {
		const fixture = new ChatFixture();
		const kb = new FakeKb();
		kb.selfId = fixture.selfId;
		const hidden = fixture.createChat(ChatType.GROUP, "Nhóm ẩn", [fixture.selfId], { externalApp: "telegram" });
		fixture.server.hideDialogFromAi(fixture.selfId, hidden, true);
		const src = fixture.createChat(ChatType.GROUP, "Đang đọc", [fixture.selfId], { externalApp: "telegram" });
		kb.intelSources = [{ chatId: BigInt(src), title: "Đang đọc", app: "telegram", state: KbIntelSourceState.OK }];
		open(fixture, kb);
		const region = await screen.findByRole("region", { name: "Nguồn tình báo" }, LONG);
		await within(region).findByText("Đang đọc", {}, LONG);
		expect(rowOf(region, "Đang đọc").textContent).toContain("Chưa chọn máy kéo tin");
		const picker = within(region).getByRole("combobox", { name: "Máy kéo tin" });
		// No machine is connected with a key: only «none» can be chosen.
		const enabled = within(picker)
			.getAllByRole("option")
			.filter((o) => !(o as HTMLOptionElement).disabled);
		expect(enabled.map((o) => o.textContent)).toEqual(["Chưa chọn máy"]);
		const hiddenRow = rowOf(region, "Nhóm ẩn");
		expect(hiddenRow.textContent).toContain("Ẩn với AI: không đọc được");
		expect((within(hiddenRow).getByRole("switch") as HTMLButtonElement).disabled).toBe(true);
	});
});
