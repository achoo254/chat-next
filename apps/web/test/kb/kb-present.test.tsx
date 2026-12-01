// A document as slides: cut from its passages the way the previous
// knowledge base cut them, moved with the keyboard, its address following
// the slide on view without adding to the history, and left with Esc or ✕.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySqlFactory } from "../../../../packages/core/test/support/node-sql.ts";
import { App } from "../../src/app.tsx";
import { buildSlides, slideFromHash } from "../../src/kb/kb-slides.ts";
import { ChatFixture, fixtureConnector } from "../support/fake-chat.ts";
import { FakeKb } from "../support/fake-kb.ts";
import { routerFetch } from "../support/router-fetch.ts";

const LONG = { timeout: 8000 };
const TEXT = "> [!TLDR]\n> Xả cặn 6 tháng một lần.\n\n## Các bước\n\n1. **Tắt nguồn** điện\n2. **Mở van** xả\n\n## Ghi lại\n\nGhi ngày làm.";

afterEach(() => {
	window.localStorage.clear();
});

describe("slides of a document", () => {
	it("open with a cover, the summary and the contents, one step a slide, and end", () => {
		const slides = buildSlides(
			{
				title: "Bảo trì",
				chunks: [
					{ anchor: "tong-quan", heading: null, markdown: "> [!TLDR]\n> Xả cặn 6 tháng một lần." },
					{ anchor: "cac-buoc", heading: "Các bước", markdown: "1. **Tắt nguồn** điện\n2. **Mở van** xả" },
				],
			},
			"vi",
		);
		expect(slides.map((s) => s.kind)).toEqual(["cover", "tldr", "toc", "section", "step", "step", "end"]);
		expect(slideFromHash("#5", slides.length)).toBe(4);
		expect(slideFromHash("#99", slides.length)).toBe(0);
		expect(slideFromHash("#abc", slides.length)).toBe(0);
	});
});

describe("presenting", () => {
	it("moves with the keys, keeps the slide in the address and leaves for the document", async () => {
		const fixture = new ChatFixture();
		const kb = new FakeKb();
		kb.selfId = fixture.selfId;
		const doc = kb.addDocument("Lịch bảo trì máy nước nóng", TEXT);
		window.localStorage.setItem(`kb:access:${fixture.selfId}`, "rw");
		// Opened from the reader, so leaving goes back to it.
		window.history.replaceState(null, "", `/kb/d/${doc.id}`);
		const rpcFetch = routerFetch((router) => {
			fixture.routes(router);
			kb.routes(router);
		});
		render(<App rpcFetch={rpcFetch} messagingConnector={fixtureConnector(fixture, async () => new MemorySqlFactory())} />);
		fireEvent.click(await screen.findByRole("link", { name: "Trình chiếu" }, LONG));
		await screen.findByText("1/9", {}, LONG);
		const historyLength = window.history.length;
		fireEvent.keyDown(window, { key: "ArrowRight" });
		await screen.findByText("2/9");
		expect(window.location.hash).toBe("#2");
		fireEvent.keyDown(window, { key: "End" });
		await screen.findByText("9/9");
		fireEvent.keyDown(window, { key: "t" });
		await screen.findByText("3/9");
		fireEvent.click(screen.getByRole("button", { name: "Ghi lại" }));
		await screen.findByText("7/9");
		expect(window.location.hash).toBe("#7");
		expect(window.history.length).toBe(historyLength);
		fireEvent.keyDown(window, { key: "Escape" });
		await waitFor(() => expect(window.location.pathname).toBe(`/kb/d/${doc.id}`), LONG);
	});
});
