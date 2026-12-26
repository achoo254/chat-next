// One file of the workspace as the machine last sent it (WsFileRead), with a
// picture's object URL (revoked when the file is read again or left).
import { useCallback, useEffect, useRef, useState } from "react";
import { WsFileKind, type WsFileReadResult } from "@achoo254/chat-proto/remote/remote";
import { ask, type WsLink } from "../ws-client.ts";

const RASTER = /^image\/(png|jpeg|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon)$/;

export type Loaded = { readonly file: WsFileReadResult; readonly url: string } | { readonly error: unknown };

export interface OpenFile {
	/** null until the first answer. */
	readonly loaded: Loaded | null;
	/** Reads the file again; resolves with it, or null when it could not be read or the view is gone. */
	readonly reload: () => Promise<WsFileReadResult | null>;
	/** The machine holds this text now (just saved here). */
	readonly saved: (text: string, written: Pick<WsFileReadResult, "size" | "mtime" | "revision">) => void;
}

async function read(link: WsLink, workspaceId: string, path: string): Promise<Loaded> {
	try {
		return { file: await ask(link, { case: "wsFileRead", value: { workspaceId, path } }, "wsFileReadResult"), url: "" };
	} catch (error) {
		return { error };
	}
}

export function useFile(link: WsLink, workspaceId: string, path: string): OpenFile {
	const [loaded, setLoaded] = useState<Loaded | null>(null);
	/** The newest read; older answers, and any after the view is gone, are dropped. */
	const newest = useRef<object | null>(null);
	const url = useRef("");
	const start = useCallback(() => {
		const turn = {};
		newest.current = turn;
		return read(link, workspaceId, path).then((next) => {
			if (newest.current !== turn) return null;
			URL.revokeObjectURL(url.current);
			url.current = "";
			if ("error" in next) {
				setLoaded(next);
				return null;
			}
			const { file } = next;
			// Only the raster kinds the machine sends; anything else (SVG comes as text) is not drawn from bytes.
			if (file.kind === WsFileKind.IMAGE && RASTER.test(file.mime)) url.current = URL.createObjectURL(new Blob([new Uint8Array(file.data)], { type: file.mime }));
			setLoaded({ file, url: url.current });
			return file;
		});
	}, [link, workspaceId, path]);
	useEffect(() => {
		void start();
		return () => {
			newest.current = null;
			URL.revokeObjectURL(url.current);
			url.current = "";
		};
	}, [start]);
	const saved = useCallback<OpenFile["saved"]>((text, written) => {
		setLoaded((now) => (now === null || "error" in now ? now : { ...now, file: { ...now.file, ...written, text } }));
	}, []);
	return { loaded, reload: start, saved };
}
