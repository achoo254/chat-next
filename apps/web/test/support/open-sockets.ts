/**
 * Fake sockets still open. Test setup closes them when a test ends: a handshake left running would finish after the
 * file's jsdom is taken down, when `Uint8Array` is Node's again and tweetnacl refuses the keys made under jsdom's.
 * Apart from fake-machine.ts, which the visual harness runs in a browser, where there is no vitest.
 */
export const openSockets = new Set<{ close(): void }>();
