// Talks to the Office editor (on its own origin, embedded in an iframe)
// through postMessage, with the protocol of the previous knowledge base:
// the frame opens at <origin>/editor?embed=1&embedOrigin=<this page>, says
// document:ready, then takes document:open-buffer and answers
// document:save with the file.
//
// The page accepts a message only when it comes from exactly that origin AND
// from that frame's own window: anything else on the page's message channel
// (another frame, a window that opened this one, an extension) is ignored.
// Requests go to that exact origin, never "*", and carry no token or cookie:
// the bytes are all the editor gets. embedOrigin is what the page says about
// itself, so it protects nothing; the editor's frame-ancestors does.
import { newOpId } from "./kb-api.ts";

export interface EditorMessage {
	readonly type: string;
	readonly id: string | undefined;
	readonly payload: { readonly file?: Blob; readonly dirty?: boolean; readonly message?: string };
}

/** The editor's address in the frame: its embed mode, told which origin embeds it. */
export function editorFrameUrl(origin: string, embedder: string): string {
	return `${origin}/editor?${new URLSearchParams({ embed: "1", embedOrigin: embedder }).toString()}`;
}

/** An https origin as configured (scheme and host only), or null for anything else. */
export function officeOrigin(configured: string): string | null {
	if (configured === "") return null;
	try {
		const url = new URL(configured);
		return url.protocol === "https:" && url.origin === configured ? url.origin : null;
	} catch {
		return null;
	}
}

/** A message of the editor's API, or null for anything else (a malformed one included). */
export function readEditorMessage(data: unknown): EditorMessage | null {
	if (typeof data !== "object" || data === null || !("type" in data) || typeof data.type !== "string" || !data.type.startsWith("document:")) return null;
	const id = "id" in data && typeof data.id === "string" ? data.id : undefined;
	const raw: object = "payload" in data && typeof data.payload === "object" && data.payload !== null ? data.payload : {};
	const payload: { file?: Blob; dirty?: boolean; message?: string } = {};
	if ("file" in raw && raw.file instanceof Blob) payload.file = raw.file;
	if ("dirty" in raw && typeof raw.dirty === "boolean") payload.dirty = raw.dirty;
	if ("message" in raw && typeof raw.message === "string") payload.message = raw.message;
	return { type: data.type, id, payload };
}

export class EditorTimeout extends Error {
	constructor(type: string) {
		super(`the editor did not answer ${type}`);
		this.name = "EditorTimeout";
	}
}

export interface EditorBridge {
	/** Sends a request and resolves with the editor's reply to it; rejects with EditorTimeout past `timeoutMs`. */
	request(type: string, payload?: Readonly<Record<string, unknown>>, timeoutMs?: number): Promise<EditorMessage>;
	dispose(): void;
}

const REQUEST_TIMEOUT_MS = 60_000;

/**
 * Connects to the editor in `frame` at `origin`. Replies (with the id of a
 * request) resolve it; events without one (document:ready,
 * document:dirty-changed, document:error) go to `onEvent`.
 */
export function connectEditor(frame: HTMLIFrameElement, origin: string, onEvent: (message: EditorMessage) => void, target: Window = window): EditorBridge {
	const waiting = new Map<string, (message: EditorMessage) => void>();
	const listener = (event: MessageEvent): void => {
		if (event.origin !== origin || event.source === null || event.source !== frame.contentWindow) return;
		const message = readEditorMessage(event.data);
		if (message === null) return;
		const resolve = message.id === undefined ? undefined : waiting.get(message.id);
		if (resolve !== undefined && message.id !== undefined) {
			waiting.delete(message.id);
			resolve(message);
		} else {
			onEvent(message);
		}
	};
	target.addEventListener("message", listener);
	return {
		request(type, payload = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
			const id = newOpId();
			return new Promise<EditorMessage>((resolve, reject) => {
				const frameWindow = frame.contentWindow;
				if (frameWindow === null) {
					reject(new EditorTimeout(type));
					return;
				}
				const timer = setTimeout(() => {
					waiting.delete(id);
					reject(new EditorTimeout(type));
				}, timeoutMs);
				waiting.set(id, (message) => {
					clearTimeout(timer);
					resolve(message);
				});
				frameWindow.postMessage({ id, type, payload }, origin);
			});
		},
		dispose() {
			target.removeEventListener("message", listener);
			waiting.clear();
		},
	};
}
