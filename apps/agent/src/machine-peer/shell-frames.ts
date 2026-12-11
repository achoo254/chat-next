// The terminal frames `tunelo term` sends and reads (docs/terminal-wire.md
// section 3), as a client of the other machine's terminal process: a 5-byte
// header (type u8, session u32), every integer big-endian. Only what a plain
// shell needs: no history, no preview. A malformed frame decodes to null.

/** Largest keystroke payload of one Input frame. */
export const MAX_INPUT = 8_192;
/** Columns and rows: 1 to 1000 each. */
export const MAX_DIM = 1_000;
const HEADER = 5;
const WIRE_VERSION = 1;

const C = { hello: 0x01, input: 0x10, resize: 0x11, attach: 0x12, ack: 0x14 } as const;
const S = { hello: 0x81, output: 0x90, snapshot: 0x91, exit: 0x92, liveSnapshot: 0x94, pong: 0x95, error: 0x9f } as const;

export type ShellFrame =
  | { type: "output"; offset: number; data: Uint8Array }
  | { type: "snapshot"; offset: number; vt: Uint8Array }
  | { type: "exit"; code: number; signal: number }
  | { type: "error"; code: number; message: string }
  | { type: "other" };

function frame(type: number, session: number, extra: number): { buf: Uint8Array; view: DataView } {
  const buf = new Uint8Array(HEADER + extra);
  const view = new DataView(buf.buffer);
  view.setUint8(0, type);
  view.setUint32(1, session);
  return { buf, view };
}

export function encodeHello(): Uint8Array {
  const { buf } = frame(C.hello, 0, 2);
  buf[HEADER] = WIRE_VERSION;
  buf[HEADER + 1] = 0; // no LIVE_HISTORY: a fresh shell has nothing to page back to
  return buf;
}

/** Keystrokes, cut into frames of at most MAX_INPUT bytes. */
export function encodeInput(session: number, data: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; at < data.length; at += MAX_INPUT) {
    const part = data.subarray(at, at + MAX_INPUT);
    const { buf } = frame(C.input, session, part.length);
    buf.set(part, HEADER);
    out.push(buf);
  }
  return out;
}

export function clampDim(n: number | undefined, fallback: number): number {
  return n !== undefined && Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_DIM) : fallback;
}

export function encodeResize(session: number, cols: number, rows: number): Uint8Array {
  const { buf, view } = frame(C.resize, session, 4);
  view.setUint16(HEADER, cols);
  view.setUint16(HEADER + 2, rows);
  return buf;
}

export function encodeAttach(session: number, lastOffset: number): Uint8Array {
  const { buf, view } = frame(C.attach, session, 8);
  view.setBigUint64(HEADER, BigInt(lastOffset));
  return buf;
}

export function encodeAck(session: number, offset: number): Uint8Array {
  const { buf, view } = frame(C.ack, session, 8);
  view.setBigUint64(HEADER, BigInt(offset));
  return buf;
}

export function decodeShellFrame(buf: Uint8Array): ShellFrame | null {
  if (buf.length < HEADER) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const type = view.getUint8(0);
  const body = buf.subarray(HEADER);
  switch (type) {
    case S.output:
      if (body.length < 8) return null;
      return { type: "output", offset: Number(view.getBigUint64(HEADER)), data: body.subarray(8) };
    case S.snapshot:
      // offset u64 · cols u16 · rows u16 · altScreen u8 · VT
      if (body.length < 13) return null;
      return { type: "snapshot", offset: Number(view.getBigUint64(HEADER)), vt: body.subarray(13) };
    case S.exit:
      if (body.length < 5) return null;
      return { type: "exit", code: view.getInt32(HEADER), signal: view.getUint8(HEADER + 4) };
    case S.error:
      if (body.length < 2) return null;
      return { type: "error", code: view.getUint16(HEADER), message: new TextDecoder().decode(body.subarray(2)) };
    case S.hello:
    case S.pong:
    case S.liveSnapshot:
      return { type: "other" };
    default:
      return { type: "other" };
  }
}
