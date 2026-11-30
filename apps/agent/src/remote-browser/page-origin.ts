/** The origin of a page URL; undefined for pages that have none (about:blank, data:, chrome://). */
export function originOf(pageUrl: string): string | undefined {
	try {
		const origin = new URL(pageUrl).origin;
		return origin === "null" ? undefined : origin;
	} catch {
		return undefined;
	}
}
