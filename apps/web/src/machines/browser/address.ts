// What the address bar's text means: an address (https when it names no scheme), an address on the
// machine itself (localhost and numeric addresses go over http, as nothing there has a certificate),
// a file of the machine by its absolute path (/Users/…/shot.jpg, C:\…\clip.mp4), or words to search for.
// Pure; the machine opens http and https, and any file or folder of its own. A file: address is shown
// back as the path it names.

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const LOCAL = /^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?([/?#]|$)/i;
const HOST = /^[^\s/?#:]+\.[^\s/?#:]+(:\d+)?([/?#]|$)/;
const POSIX_PATH = /^\/[^/]/;
const WINDOWS_PATH = /^[a-z]:[\\/]/i;

export const SEARCH_URL = "https://www.google.com/search?q=";

/** The address to go to for what was typed; null when nothing was. */
export function addressToUrl(input: string): string | null {
	const text = input.trim();
	if (text === "") return null;
	if (SCHEME.test(text)) return text;
	if (POSIX_PATH.test(text) || WINDOWS_PATH.test(text)) return fileUrl(text);
	if (/\s/.test(text)) return `${SEARCH_URL}${encodeURIComponent(text)}`;
	if (LOCAL.test(text)) return `http://${text}`;
	if (HOST.test(text)) return `https://${text}`;
	return `${SEARCH_URL}${encodeURIComponent(text)}`;
}

/** The file: address of an absolute path of the machine, each part of it escaped. */
function fileUrl(path: string): string {
	const parts = path.replace(/\\/g, "/").split("/").map((part) => encodeURIComponent(part));
	// A Windows drive (C:) stays as it is: file:///C:/…
	if (WINDOWS_PATH.test(path)) return `file:///${path.slice(0, 2)}/${parts.slice(1).join("/")}`;
	return `file://${parts.join("/")}`;
}

/** What the address bar shows for an address: the path of a file of the machine, else the address. */
export function urlToAddress(url: string): string {
	if (!/^file:\/\//i.test(url)) return url;
	let path: string;
	try {
		path = decodeURIComponent(new URL(url).pathname);
	} catch {
		return url;
	}
	// file:///C:/Users/a → C:\Users\a
	return /^\/[a-z]:\//i.test(path) ? path.slice(1).replace(/\//g, "\\") : path;
}
