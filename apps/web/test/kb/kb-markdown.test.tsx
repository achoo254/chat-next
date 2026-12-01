// A document's Markdown in the reader: the knowledge base's own syntax
// (summary box, callouts, step cards, [[ ]] links), images only through the
// server's signed URLs, and no HTML or unsafe link from a document.
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { KbMarkdown, linkWikilinks, resolveWikilinks, stepMark, type MarkdownContext } from "../../src/kb/kb-markdown.tsx";
import { viKb } from "../../src/kb/copy-vi.ts";

const TARGET = "0f1e2d3c-4b5a-4968-8776-655443322110";

function context(init: Partial<MarkdownContext> = {}): MarkdownContext {
	return { copy: viKb, wikilink: resolveWikilinks([{ documentId: TARGET, title: "Số điện thoại thợ sửa", written: "Số điện thoại thợ sửa" }]), imageUrls: {}, ...init };
}

function draw(markdown: string, init: Partial<MarkdownContext> = {}): HTMLElement {
	return render(<KbMarkdown markdown={markdown} context={context(init)} />).container;
}

describe("[[ ]] links", () => {
	it("links each [[ ]] by the text the server says it is written with, and leaves the rest as written", () => {
		const resolve = resolveWikilinks([{ documentId: TARGET, title: "Số điện thoại thợ sửa", written: "thợ sửa" }]);
		expect(resolve("thợ sửa")).toBe(TARGET);
		expect(resolve("Thợ Sửa")).toBe(TARGET);
		// Another text that merely sits in the target's title is not this link.
		expect(resolve("Số điện thoại")).toBeUndefined();
		expect(resolve(TARGET.toUpperCase())).toBe(TARGET);
		expect(resolve("Khác")).toBeUndefined();
		expect(linkWikilinks("Xem [[thợ sửa|thợ]] và [[Khác]]", resolve)).toBe(`Xem [thợ](kb-wiki:${TARGET}) và [[Khác]]`);
	});

	it("never joins a link to the target of another that only looks alike", () => {
		const DOCKER = "11111111-2222-4333-8444-555555555555";
		const COMPOSE = "66666666-7777-4888-8999-aaaaaaaaaaaa";
		const resolve = resolveWikilinks([
			{ documentId: COMPOSE, title: "Docker Compose", written: "compose" },
			{ documentId: DOCKER, title: "Docker", written: "Docker" },
		]);
		expect(resolve("compose")).toBe(COMPOSE);
		expect(resolve("Docker")).toBe(DOCKER);
		expect(resolve("Docker Compose")).toBeUndefined();
	});

	it("never rewrites code", () => {
		const resolve = resolveWikilinks([{ documentId: TARGET, title: "A", written: "A" }]);
		expect(linkWikilinks("`[[A]]` [[A]]\n```\n[[A]]\n```", resolve)).toBe(`\`[[A]]\` [A](kb-wiki:${TARGET})\n\`\`\`\n[[A]]\n\`\`\``);
	});

	it("opens the linked document in place", () => {
		const root = draw("Xem thêm [[Số điện thoại thợ sửa]].");
		const link = screen.getByRole("link", { name: "Số điện thoại thợ sửa" });
		expect(link.getAttribute("href")).toBe(`/kb/d/${TARGET}`);
		expect(link.getAttribute("target")).toBeNull();
		expect(root.textContent).not.toContain("[[");
	});
});

describe("the knowledge base's blocks", () => {
	it("draws the TL;DR box and the callouts without their marks", () => {
		const root = draw("> [!TLDR]\n> Xả cặn 6 tháng một lần.\n\n> [!WARNING] Tắt điện trước.");
		expect(screen.getByRole("note", { name: "Tóm tắt" }).textContent).toContain("Xả cặn 6 tháng một lần.");
		expect(screen.getByRole("note", { name: "Cảnh báo" }).textContent).toContain("Tắt điện trước.");
		expect(root.textContent).not.toContain("[!");
	});

	it("draws an ordered list of bold terms as numbered step cards", () => {
		const root = draw("1. **Bước 1** Tắt nguồn\n2. **Chờ nguội** rồi mở van\n");
		const list = root.querySelector("ol.kb-steps");
		expect(list).not.toBeNull();
		expect([...(list?.querySelectorAll("li") ?? [])].map((li) => li.dataset.mark)).toEqual(["1", "C"]);
		expect(stepMark("Step 3: cài")).toBe("3");
		// A plain ordered list stays a list.
		expect(draw("1. một\n2. hai").querySelector("ol.kb-steps")).toBeNull();
	});

	it("draws tables with their headers", () => {
		draw("| Việc | Lần tới |\n|---|---|\n| Xả cặn | Tháng 3 |");
		expect(screen.getByRole("columnheader", { name: "Lần tới" })).toBeTruthy();
		expect(screen.getByRole("cell", { name: "Xả cặn" })).toBeTruthy();
	});
});

describe("safety", () => {
	it("shows raw HTML as text, never as markup", () => {
		const root = draw('<img src=x onerror="alert(1)"> <script>alert(1)</script>');
		expect(root.querySelector("img, script")).toBeNull();
		expect(root.textContent).toContain("<script>");
	});

	it("drops unsafe links and opens outside links in a new tab without an opener", () => {
		const root = draw("[bad](javascript:alert(1)) [ok](https://example.com)");
		expect(root.querySelector('a[href^="javascript"]')).toBeNull();
		const ok = screen.getByRole("link", { name: /ok/ });
		expect(ok.getAttribute("target")).toBe("_blank");
		expect(ok.getAttribute("rel")).toBe("noopener noreferrer");
	});

	it("shows only the images the server signed; any other address is a link", () => {
		const root = draw("![Sơ đồ](/content-img/a.webp) ![Ngoài](https://tracker.example/p.png)", {
			imageUrls: { "/content-img/a.webp": "https://media.example/kb/i/token" },
		});
		const images = root.querySelectorAll("img");
		expect(images).toHaveLength(1);
		expect(images[0]?.getAttribute("src")).toBe("https://media.example/kb/i/token");
		expect(screen.getByRole("link", { name: "Ảnh: Ngoài" })).toBeTruthy();
	});

	it("opens the previous app's document links in place", () => {
		draw(`[cũ](/d/${TARGET}#buoc-2)`);
		expect(screen.getByRole("link", { name: "cũ" }).getAttribute("href")).toBe(`/kb/d/${TARGET}#buoc-2`);
	});
});
