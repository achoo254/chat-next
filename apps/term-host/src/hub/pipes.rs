//! Byte pipes to another machine (`pipe.rs`) in the hub: their transports
//! (the agent's relay at once, a WebRTC peer once open), the commands and
//! the events `pipe_state` and `pipe_closed`.

use serde_json::{json, Value};

use super::Hub;
use crate::commands::{code, CmdError, SignalKind};
use crate::conn::RelaySink;
use crate::pipe::{self, close_frame, CloseCode, Pipe, PipeIo, PipeNotify, Step};
use crate::rtc::{self, DirectSink, EndReason, PeerEvent, PeerHandle};

/// One pipe and the ways to the other machine.
pub(super) struct PipeConn {
    pipe: Pipe,
    relay: Option<RelaySink>,
    direct: Option<DirectSink>,
    peer: Option<PeerHandle>,
    /// The direct path opened at least once.
    ever_direct: bool,
    /// The `pipe_open` waiting for the local port (machine called).
    connect_reply: Option<Value>,
}

impl PipeConn {
    pub(super) fn peer_id(&self) -> Option<u64> {
        self.peer.as_ref().map(|p| p.id)
    }

    /// Send frames on the path in use; false when there is none.
    fn send(&mut self, frames: Vec<Vec<u8>>) -> bool {
        for f in frames {
            if let Some(d) = self.direct.as_mut() {
                d.send_with(f.len(), |b| b.extend_from_slice(&f));
            } else if let Some(r) = self.relay.as_ref() {
                if !r.send_bytes(&f) {
                    return false;
                }
            } else {
                return false;
            }
        }
        true
    }

    fn state(&self) -> &'static str {
        if self.direct.is_some() {
            "direct"
        } else {
            "relay"
        }
    }
}

fn err(code: &'static str, message: impl Into<String>) -> CmdError {
    CmdError {
        code,
        message: message.into(),
    }
}

impl Hub {
    /// `pipe_open`; the machine called answers once its port did.
    pub(super) fn pipe_open(&mut self, id: Value, conn: u32, offer: bool, port: u16, direct: bool) {
        let result = self.start_pipe(&id, conn, offer, port, direct);
        if let Some(r) = result {
            self.reply(&id, r);
        }
    }

    fn start_pipe(
        &mut self,
        id: &Value,
        conn: u32,
        offer: bool,
        port: u16,
        direct: bool,
    ) -> Option<Result<Value, CmdError>> {
        if self.conns.contains_key(&conn) || self.pipes.contains_key(&conn) {
            return Some(Err(err(code::BAD_REQUEST, "conn in use")));
        }
        if self.pipes.len() >= pipe::MAX_PIPES {
            return Some(Err(err(code::BAD_REQUEST, "too many pipes")));
        }
        let Some(tx) = self.agent.as_ref().map(|a| a.tx.clone()) else {
            return Some(Err(err(code::INTERNAL, "no agent link")));
        };
        let notify = PipeNotify::new(conn, self.control_tx.clone());
        let mut pc = PipeConn {
            pipe: Pipe::new(notify.clone()),
            relay: Some(RelaySink::new(conn, tx)),
            direct: None,
            peer: None,
            ever_direct: false,
            connect_reply: None,
        };
        let result = if offer {
            let door = match pipe::open_door(notify) {
                Ok(d) => d,
                Err(e) => return Some(Err(err(code::INTERNAL, format!("no door: {e}")))),
            };
            if direct {
                match rtc::start_offer(conn, &self.cfg.rtc, self.control_tx.clone()) {
                    Ok(p) => pc.peer = Some(p),
                    // The relay still carries the pipe.
                    Err(e) => self
                        .cfg
                        .log
                        .warn(&format!("pipe {conn}: no direct path ({e})")),
                }
            }
            Some(Ok(json!({ "port": door.0, "token": door.1 })))
        } else {
            if let Err(e) = pipe::connect_local(port, notify) {
                return Some(Err(err(code::INTERNAL, format!("cannot connect: {e}"))));
            }
            pc.connect_reply = Some(id.clone());
            None
        };
        self.cfg.log.info(&format!(
            "pipe {conn} opened ({})",
            if offer { "calling" } else { "called" }
        ));
        self.pipes.insert(conn, pc);
        result
    }

    pub(super) fn pipe_close_cmd(&mut self, conn: u32) -> Result<Value, CmdError> {
        if !self.pipes.contains_key(&conn) {
            return Err(err(code::NO_SUCH_CONN, "no such pipe"));
        }
        self.close_pipe(conn, "closed", Some(CloseCode::Closed));
        Ok(json!({}))
    }

    /// `signal` for a pipe: the machine called answers an offer; the calling
    /// machine takes the answer.
    pub(super) fn pipe_signal(
        &mut self,
        conn: u32,
        kind: SignalKind,
        sdp: Option<String>,
        candidate: Option<String>,
    ) -> Result<Value, CmdError> {
        let Some(pc) = self.pipes.get_mut(&conn) else {
            return Err(err(code::NO_SUCH_CONN, "no such conn"));
        };
        match kind {
            SignalKind::Offer => {
                let offer = rtc::parse_offer(sdp.as_deref().unwrap_or_default())
                    .map_err(|e| err(code::BAD_REQUEST, e))?;
                pc.direct = None;
                pc.peer = None;
                let handle = rtc::start(conn, offer, &self.cfg.rtc, self.control_tx.clone())
                    .map_err(|e| err(code::INTERNAL, format!("cannot start peer: {e}")))?;
                pc.peer = Some(handle);
            }
            SignalKind::Answer => match (&pc.peer, sdp) {
                (Some(p), Some(sdp)) => p.set_answer(sdp),
                _ => return Err(err(code::BAD_REQUEST, "no offer waits for an answer")),
            },
            SignalKind::Candidate => {
                if let (Some(p), Some(text)) = (pc.peer.as_ref(), candidate) {
                    p.add_candidate(text);
                }
            }
            SignalKind::End => {
                if pc.peer.is_some() {
                    self.end_pipe_direct(conn, None);
                }
            }
        }
        Ok(json!({}))
    }

    /// A frame of the other machine on the relay (`buf[4..]`).
    pub(super) fn on_pipe_relay(&mut self, conn: u32, buf: &[u8]) {
        self.on_pipe_frame(conn, buf.get(4..).unwrap_or_default());
    }

    fn on_pipe_frame(&mut self, conn: u32, frame: &[u8]) {
        let Some(pc) = self.pipes.get_mut(&conn) else {
            return;
        };
        let mut out = Vec::new();
        let step = pc.pipe.on_frame(frame, &mut out);
        self.after(conn, out, step);
    }

    /// Send what a step produced and end the pipe when it is over.
    fn after(&mut self, conn: u32, out: Vec<Vec<u8>>, step: Step) {
        let Some(pc) = self.pipes.get_mut(&conn) else {
            return;
        };
        if !pc.send(out) {
            self.close_pipe(conn, "transport_closed", None);
            return;
        }
        match step {
            Step::Continue => {}
            Step::Done => self.close_pipe(conn, "done", None),
            Step::Fail(reason) => {
                let tell = (!reason.starts_with("remote_")).then_some(CloseCode::Error);
                self.close_pipe(conn, reason, tell);
            }
        }
    }

    pub(super) fn on_pipe_peer(&mut self, conn: u32, event: PeerEvent) {
        match event {
            PeerEvent::Frame { buf } => {
                if self.pipes.get(&conn).is_some_and(|p| p.direct.is_some()) {
                    self.on_pipe_frame(conn, &buf);
                }
            }
            PeerEvent::Offer { sdp } => {
                self.emit(json!({ "event": "signal", "conn": conn, "kind": "offer", "sdp": sdp }));
            }
            PeerEvent::Answer { sdp } => {
                self.emit(json!({ "event": "signal", "conn": conn, "kind": "answer", "sdp": sdp }));
            }
            PeerEvent::Candidate { candidate } => {
                self.emit(json!({
                    "event": "signal", "conn": conn, "kind": "candidate", "candidate": candidate,
                }));
            }
            PeerEvent::Open { sink } => {
                let Some(pc) = self.pipes.get_mut(&conn) else {
                    return;
                };
                pc.direct = Some(sink);
                pc.ever_direct = true;
                let mut out = Vec::new();
                pc.pipe.resend(&mut out);
                self.cfg.log.info(&format!("pipe {conn}: direct path open"));
                self.emit(json!({ "event": "pipe_state", "conn": conn, "state": "direct" }));
                self.after(conn, out, Step::Continue);
            }
            PeerEvent::Rtt { ms } => {
                if self.pipes.get(&conn).is_some_and(|p| p.direct.is_some()) {
                    let ms = (ms * 10.0).round() / 10.0;
                    self.emit(json!({
                        "event": "pipe_state", "conn": conn, "state": "direct", "rttMs": ms,
                    }));
                }
            }
            PeerEvent::Ended { reason } => self.end_pipe_direct(conn, Some(reason)),
        }
    }

    /// The direct peer is gone: back to the relay, sending again what the
    /// other machine has not acknowledged.
    fn end_pipe_direct(&mut self, conn: u32, reason: Option<EndReason>) {
        if let Some(r) = reason {
            self.emit(
                json!({ "event": "signal", "conn": conn, "kind": "end", "reason": r.as_str() }),
            );
        }
        let Some(pc) = self.pipes.get_mut(&conn) else {
            return;
        };
        pc.peer = None;
        let had_direct = pc.direct.take().is_some();
        if pc.relay.is_none() {
            self.close_pipe(conn, "transport_closed", None);
            return;
        }
        if had_direct {
            let mut out = Vec::new();
            pc.pipe.resend(&mut out);
            self.emit(json!({ "event": "pipe_state", "conn": conn, "state": "relay" }));
            self.after(conn, out, Step::Continue);
        }
    }

    pub(super) fn on_pipe_io(&mut self, conn: u32, id: u64, io: PipeIo) {
        let Some(pc) = self.pipes.get_mut(&conn) else {
            return;
        };
        if pc.pipe.notify.id != id {
            return;
        }
        let mut out = Vec::new();
        let step = match io {
            PipeIo::Connected(stream) | PipeIo::Attached(stream) => {
                let reply = pc.connect_reply.take();
                match pc.pipe.attach(stream, &mut out) {
                    Ok(step) => {
                        if let Some(id) = reply {
                            self.reply(&id, Ok(json!({})));
                        }
                        step
                    }
                    Err(_) => Step::Fail("socket_error"),
                }
            }
            PipeIo::ConnectFailed(why) => {
                if let Some(id) = pc.connect_reply.take() {
                    self.reply(&id, Err(err("connect_failed", why)));
                }
                self.close_pipe(conn, "connect_failed", None);
                return;
            }
            PipeIo::DoorFailed => Step::Fail("door"),
            PipeIo::Read(d) => pc.pipe.on_read(Some(d), &mut out),
            PipeIo::ReadEof => pc.pipe.on_read(None, &mut out),
            PipeIo::Written(n) => pc.pipe.on_written(n, &mut out),
            PipeIo::ReadFailed | PipeIo::WriteFailed => Step::Fail("socket_error"),
        };
        self.after(conn, out, step);
    }

    /// End a pipe: `tell` sends `Close` to the other machine first.
    pub(super) fn close_pipe(&mut self, conn: u32, reason: &str, tell: Option<CloseCode>) {
        let Some(mut pc) = self.pipes.remove(&conn) else {
            return;
        };
        if let Some(code) = tell {
            pc.send(vec![close_frame(code)]);
        }
        pc.pipe.close();
        let (bytes_in, bytes_out) = pc.pipe.bytes();
        if let Some(id) = pc.connect_reply.take() {
            self.reply(
                &id,
                Err(err(code::INTERNAL, format!("pipe closed ({reason})"))),
            );
        }
        self.cfg.log.info(&format!("pipe {conn} closed ({reason})"));
        self.emit(json!({
            "event": "pipe_closed",
            "conn": conn,
            "reason": reason,
            "bytesIn": bytes_in,
            "bytesOut": bytes_out,
            "direct": pc.ever_direct,
            "state": pc.state(),
        }));
    }

    /// Close every pipe (agent gone, shutdown).
    pub(super) fn close_pipes(&mut self, reason: &str) {
        let ids: Vec<u32> = self.pipes.keys().copied().collect();
        for id in ids {
            self.close_pipe(id, reason, Some(CloseCode::Closed));
        }
    }
}
