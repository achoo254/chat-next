// What the browser tab's address bar does with what is typed.
import { describe, expect, it } from "vitest";
import { addressToUrl, SEARCH_URL, urlToAddress } from "../../src/machines/browser/address.ts";

describe("addressToUrl", () => {
	it("keeps an address that has its scheme", () => {
		expect(addressToUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
		expect(addressToUrl("  http://example.com  ")).toBe("http://example.com");
	});

	it("puts https before a bare site name, with a path or a port", () => {
		expect(addressToUrl("example.com")).toBe("https://example.com");
		expect(addressToUrl("docs.example.com/guide#top")).toBe("https://docs.example.com/guide#top");
		expect(addressToUrl("example.com:8443/x")).toBe("https://example.com:8443/x");
	});

	it("uses http for the machine itself", () => {
		expect(addressToUrl("localhost:3000")).toBe("http://localhost:3000");
		expect(addressToUrl("192.168.1.10/admin")).toBe("http://192.168.1.10/admin");
	});

	it("searches for words, and for one word that is no address", () => {
		expect(addressToUrl("giá vàng hôm nay")).toBe(`${SEARCH_URL}${encodeURIComponent("giá vàng hôm nay")}`);
		expect(addressToUrl("vitest")).toBe(`${SEARCH_URL}vitest`);
	});

	it("does not take a scheme without slashes for an address", () => {
		expect(addressToUrl("javascript:alert(1)")).toBe(`${SEARCH_URL}${encodeURIComponent("javascript:alert(1)")}`);
	});

	it("opens an absolute path of the machine as a file, spaces and Vietnamese included", () => {
		expect(addressToUrl("/var/folders/r5/T/screenshot-1.jpg")).toBe("file:///var/folders/r5/T/screenshot-1.jpg");
		expect(addressToUrl("/Users/a/Ảnh chụp.png")).toBe(`file:///Users/a/${encodeURIComponent("Ảnh chụp.png")}`);
		expect(addressToUrl("C:\\Users\\a\\clip 1.mp4")).toBe("file:///C:/Users/a/clip%201.mp4");
		expect(addressToUrl("file:///tmp/a.png")).toBe("file:///tmp/a.png");
	});

	it("does nothing for an empty bar", () => {
		expect(addressToUrl("   ")).toBeNull();
	});
});

describe("urlToAddress", () => {
	it("shows a file of the machine by its path, and gives back the same address when typed", () => {
		const posix = "/Users/a/Ảnh chụp.png";
		expect(urlToAddress(addressToUrl(posix) ?? "")).toBe(posix);
		expect(urlToAddress("file:///C:/Users/a/clip%201.mp4")).toBe("C:\\Users\\a\\clip 1.mp4");
		expect(addressToUrl(urlToAddress("file:///C:/Users/a/clip%201.mp4"))).toBe("file:///C:/Users/a/clip%201.mp4");
	});

	it("leaves any other address as it is", () => {
		expect(urlToAddress("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
		expect(urlToAddress("about:blank")).toBe("about:blank");
	});
});
