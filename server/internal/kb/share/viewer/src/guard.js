// The frame's first script, before any viewer code: CSP has no working switch for WebRTC or WebTransport, so
// their constructors are taken away for good (not writable, not configurable).
for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "WebTransport"]) {
	Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false });
}
