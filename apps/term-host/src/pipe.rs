//! Byte pipes between machines of one account (ADR 0048): one TCP stream
//! carried between this daemon and the other machine's, over the relay (the
//! agents' end-to-end link) at once and over a WebRTC peer once it opens.
//!
//! The machine called connects to `127.0.0.1:<port>` (its SSH server). The
//! calling machine opens a one-time local port with a token (the "door")
//! that `tunelo connect` joins; its bytes never pass through the agent.
//!
//! Every data byte has an offset. A side keeps what it sent until the other
//! side acknowledges it (after writing it to its socket), and sends again
//! from the acknowledged offset whenever it changes path, so a switch in
//! either direction loses nothing; the receiver drops what it already has.
//! At most [`WINDOW`] bytes are unacknowledged: the socket reader waits.

use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crossbeam_channel::Sender;

use crate::control::{token_matches, ControlMsg};

/// Most bytes in flight (sent, not acknowledged) per direction.
pub const WINDOW: u64 = 1024 * 1024;
/// Most data bytes in one frame.
pub const CHUNK: usize = 32 * 1024;
/// Most pipes at once.
pub const MAX_PIPES: usize = 64;
/// The door waits this long for `tunelo connect`, and for its token.
const DOOR_WAIT: Duration = Duration::from_secs(10);
const DOOR_POLL: Duration = Duration::from_millis(20);
/// Connecting to the local port of the machine called.
const CONNECT_WAIT: Duration = Duration::from_secs(5);
/// The door token: 32 random bytes, hex, then a newline.
const TOKEN_BYTES: usize = 32;

/// Frame types.
mod ty {
    pub const DATA: u8 = 1;
    pub const ACK: u8 = 2;
    pub const EOF: u8 = 3;
    pub const CLOSE: u8 = 4;
}

/// Why a side gave up on the pipe (`Close`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseCode {
    /// Its socket failed, or the other side broke the protocol.
    Error = 1,
    /// Closed on purpose (owner turned SSH off, shutdown, agent gone).
    Closed = 2,
}

/// One frame between the two daemons. Offsets count data bytes from 0.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PipeFrame<'a> {
    Data {
        offset: u64,
        data: &'a [u8],
    },
    /// Everything below `offset` was written to the socket; `eof`: the end
    /// was reached too and the socket's write side is shut.
    Ack {
        offset: u64,
        eof: bool,
    },
    /// The sender's socket ended at `offset`.
    Eof {
        offset: u64,
    },
    Close {
        code: CloseCode,
    },
}

pub fn encode(f: &PipeFrame<'_>, out: &mut Vec<u8>) {
    match f {
        PipeFrame::Data { offset, data } => {
            out.push(ty::DATA);
            out.extend_from_slice(&offset.to_be_bytes());
            out.extend_from_slice(data);
        }
        PipeFrame::Ack { offset, eof } => {
            out.push(ty::ACK);
            out.extend_from_slice(&offset.to_be_bytes());
            out.push(u8::from(*eof));
        }
        PipeFrame::Eof { offset } => {
            out.push(ty::EOF);
            out.extend_from_slice(&offset.to_be_bytes());
        }
        PipeFrame::Close { code } => {
            out.push(ty::CLOSE);
            out.push(*code as u8);
        }
    }
}

pub fn frame_len(f: &PipeFrame<'_>) -> usize {
    match f {
        PipeFrame::Data { data, .. } => 9 + data.len(),
        PipeFrame::Ack { .. } => 10,
        PipeFrame::Eof { .. } => 9,
        PipeFrame::Close { .. } => 2,
    }
}

pub fn decode(buf: &[u8]) -> Option<PipeFrame<'_>> {
    let (&t, rest) = buf.split_first()?;
    let offset =
        |b: &[u8]| -> Option<u64> { Some(u64::from_be_bytes(b.get(..8)?.try_into().ok()?)) };
    match t {
        ty::DATA if rest.len() > 8 && rest.len() <= 8 + CHUNK => Some(PipeFrame::Data {
            offset: offset(rest)?,
            data: rest.get(8..)?,
        }),
        ty::ACK if rest.len() == 9 => Some(PipeFrame::Ack {
            offset: offset(rest)?,
            eof: rest.get(8) == Some(&1),
        }),
        ty::EOF if rest.len() == 8 => Some(PipeFrame::Eof {
            offset: offset(rest)?,
        }),
        ty::CLOSE if rest.len() == 1 => Some(PipeFrame::Close {
            code: if rest.first() == Some(&2) {
                CloseCode::Closed
            } else {
                CloseCode::Error
            },
        }),
        _ => None,
    }
}

/// What the socket threads, the door and the connector tell the hub
/// (`ControlMsg::Pipe`).
pub enum PipeIo {
    /// The local port answered (machine called).
    Connected(TcpStream),
    ConnectFailed(String),
    /// `tunelo connect` came with the right token (calling machine).
    Attached(TcpStream),
    /// Nobody came, or with a wrong token.
    DoorFailed,
    Read(Vec<u8>),
    ReadEof,
    ReadFailed,
    Written(usize),
    WriteFailed,
}

enum WriteCmd {
    Data(Vec<u8>),
    Shutdown,
}

/// What the socket reader may still read: it waits while [`WINDOW`] bytes
/// are unacknowledged.
#[derive(Default)]
struct Credit {
    /// Acknowledged offset, and whether the pipe is closing.
    state: Mutex<(u64, bool)>,
    cv: Condvar,
}

impl Credit {
    fn acked(&self, offset: u64) {
        if let Ok(mut s) = self.state.lock() {
            s.0 = s.0.max(offset);
        }
        self.cv.notify_all();
    }

    fn close(&self) {
        if let Ok(mut s) = self.state.lock() {
            s.1 = true;
        }
        self.cv.notify_all();
    }

    /// Wait until `read` bytes leave room; false when closing.
    fn wait(&self, read: u64) -> bool {
        let Ok(mut s) = self.state.lock() else {
            return false;
        };
        while !s.1 && read.saturating_sub(s.0) >= WINDOW {
            s = match self.cv.wait(s) {
                Ok(s) => s,
                Err(_) => return false,
            };
        }
        !s.1
    }
}

static NEXT_PIPE: AtomicU64 = AtomicU64::new(1);

/// Sends `PipeIo` of one pipe to the hub.
#[derive(Clone)]
pub struct PipeNotify {
    pub conn: u32,
    pub id: u64,
    hub: Sender<ControlMsg>,
}

impl PipeNotify {
    pub fn new(conn: u32, hub: Sender<ControlMsg>) -> Self {
        PipeNotify {
            conn,
            id: NEXT_PIPE.fetch_add(1, Ordering::Relaxed),
            hub,
        }
    }

    fn send(&self, io: PipeIo) -> bool {
        self.hub
            .send(ControlMsg::Pipe {
                conn: self.conn,
                pipe: self.id,
                io,
            })
            .is_ok()
    }
}

/// Connect to `127.0.0.1:port` in a thread of its own.
pub fn connect_local(port: u16, notify: PipeNotify) -> io::Result<()> {
    thread::Builder::new()
        .name(format!("pipe-connect-{}", notify.conn))
        .spawn(move || {
            let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
            match TcpStream::connect_timeout(&addr, CONNECT_WAIT) {
                Ok(s) => notify.send(PipeIo::Connected(s)),
                Err(e) => notify.send(PipeIo::ConnectFailed(e.kind().to_string())),
            };
        })?;
    Ok(())
}

/// Open the door: a port on 127.0.0.1 that takes one connection, which must
/// send the token and a newline first. Returns the port and the token.
pub fn open_door(notify: PipeNotify) -> io::Result<(u16, String)> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    let mut raw = [0u8; TOKEN_BYTES];
    getrandom::fill(&mut raw).map_err(|e| io::Error::other(e.to_string()))?;
    let token: String = raw.iter().map(|b| format!("{b:02x}")).collect();
    let expected = token.clone();
    thread::Builder::new()
        .name(format!("pipe-door-{}", notify.conn))
        .spawn(move || {
            let io = match admit(&listener, &expected) {
                Some(s) => PipeIo::Attached(s),
                None => PipeIo::DoorFailed,
            };
            notify.send(io);
        })?;
    Ok((port, token))
}

/// The first connection to the door, if it shows the token in time.
fn admit(listener: &TcpListener, token: &str) -> Option<TcpStream> {
    let deadline = Instant::now() + DOOR_WAIT;
    let mut stream = loop {
        match listener.accept() {
            Ok((s, _)) => break s,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline => {
                thread::sleep(DOOR_POLL);
            }
            Err(_) => return None,
        }
    };
    stream.set_nonblocking(false).ok()?;
    stream
        .set_read_timeout(Some(
            deadline
                .saturating_duration_since(Instant::now())
                .max(DOOR_POLL),
        ))
        .ok()?;
    // Byte by byte, so nothing after the newline is taken from the stream.
    let mut line = Vec::with_capacity(TOKEN_BYTES * 2);
    let mut byte = [0u8; 1];
    loop {
        stream.read_exact(&mut byte).ok()?;
        if byte[0] == b'\n' {
            break;
        }
        if line.len() >= TOKEN_BYTES * 2 {
            return None;
        }
        line.push(byte[0]);
    }
    if !token_matches(std::str::from_utf8(&line).ok()?, token) {
        return None;
    }
    stream.set_read_timeout(None).ok()?;
    Some(stream)
}

/// The socket of a pipe and its two threads.
struct Socket {
    stream: TcpStream,
    writer: Sender<WriteCmd>,
}

fn start_threads(
    stream: TcpStream,
    credit: Arc<Credit>,
    notify: &PipeNotify,
) -> io::Result<Socket> {
    let _ = stream.set_nodelay(true);
    let mut reader = stream.try_clone()?;
    let mut writer_stream = stream.try_clone()?;
    let (writer, rx) = crossbeam_channel::unbounded::<WriteCmd>();
    let n = notify.clone();
    thread::Builder::new()
        .name(format!("pipe-read-{}", notify.conn))
        .spawn(move || {
            let mut read: u64 = 0;
            let mut buf = vec![0u8; CHUNK];
            loop {
                if !credit.wait(read) {
                    return;
                }
                match reader.read(&mut buf) {
                    Ok(0) => {
                        n.send(PipeIo::ReadEof);
                        return;
                    }
                    Ok(k) => {
                        read += k as u64;
                        if !n.send(PipeIo::Read(buf[..k].to_vec())) {
                            return;
                        }
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                    Err(_) => {
                        n.send(PipeIo::ReadFailed);
                        return;
                    }
                }
            }
        })?;
    let n = notify.clone();
    thread::Builder::new()
        .name(format!("pipe-write-{}", notify.conn))
        .spawn(move || {
            while let Ok(cmd) = rx.recv() {
                match cmd {
                    WriteCmd::Data(d) => {
                        if writer_stream.write_all(&d).is_err() {
                            n.send(PipeIo::WriteFailed);
                            return;
                        }
                        if !n.send(PipeIo::Written(d.len())) {
                            return;
                        }
                    }
                    WriteCmd::Shutdown => {
                        let _ = writer_stream.shutdown(Shutdown::Write);
                    }
                }
            }
        })?;
    Ok(Socket { stream, writer })
}

/// What the hub must do after the pipe took something in.
#[derive(Debug, PartialEq, Eq)]
pub enum Step {
    Continue,
    /// Both directions ended and were acknowledged.
    Done,
    /// The other side broke the protocol or closed: give up.
    Fail(&'static str),
}

/// The byte state of one pipe, without its transports: the hub sends the
/// frames it returns on whichever path is in use.
pub struct Pipe {
    pub notify: PipeNotify,
    credit: Arc<Credit>,
    socket: Option<Socket>,
    // Socket to the other machine.
    /// Bytes from `out_acked` to `out_read`, kept until acknowledged.
    out: VecDeque<u8>,
    out_acked: u64,
    out_sent: u64,
    out_read: u64,
    read_eof: bool,
    eof_sent: bool,
    eof_acked: bool,
    // Other machine to socket.
    in_recv: u64,
    in_written: u64,
    /// Received before the socket was there.
    early: VecDeque<Vec<u8>>,
    /// The other side's end, once every byte before it arrived.
    in_eof: Option<u64>,
    shut_write: bool,
}

impl Pipe {
    pub fn new(notify: PipeNotify) -> Self {
        Pipe {
            notify,
            credit: Arc::default(),
            socket: None,
            out: VecDeque::new(),
            out_acked: 0,
            out_sent: 0,
            out_read: 0,
            read_eof: false,
            eof_sent: false,
            eof_acked: false,
            in_recv: 0,
            in_written: 0,
            early: VecDeque::new(),
            in_eof: None,
            shut_write: false,
        }
    }

    /// Bytes written to the socket, and bytes the other side acknowledged.
    pub fn bytes(&self) -> (u64, u64) {
        (self.in_written, self.out_acked)
    }

    pub fn has_socket(&self) -> bool {
        self.socket.is_some()
    }

    /// The socket is there: start reading and writing it.
    pub fn attach(&mut self, stream: TcpStream, out: &mut Vec<Vec<u8>>) -> io::Result<Step> {
        let socket = start_threads(stream, self.credit.clone(), &self.notify)?;
        for d in self.early.drain(..) {
            let _ = socket.writer.send(WriteCmd::Data(d));
        }
        self.socket = Some(socket);
        self.maybe_shut();
        if self.shut_write {
            out.push(self.ack_frame());
        }
        Ok(self.step())
    }

    /// Stop the threads and close the socket.
    pub fn close(&mut self) {
        self.credit.close();
        if let Some(s) = self.socket.take() {
            let _ = s.stream.shutdown(Shutdown::Both);
        }
    }

    /// A new path is in use: everything not acknowledged goes again, with
    /// our acknowledgement, so the other side can release and resend too.
    pub fn resend(&mut self, out: &mut Vec<Vec<u8>>) {
        self.out_sent = self.out_acked;
        self.eof_sent = false;
        out.push(self.ack_frame());
        self.pump(out);
    }

    fn ack_frame(&self) -> Vec<u8> {
        own(&PipeFrame::Ack {
            offset: self.in_written,
            eof: self.shut_write,
        })
    }

    /// Frames for what was read and not sent on this path yet.
    pub fn pump(&mut self, out: &mut Vec<Vec<u8>>) {
        while self.out_sent < self.out_read {
            let from = (self.out_sent - self.out_acked) as usize;
            let len = ((self.out_read - self.out_sent) as usize).min(CHUNK);
            let mut buf = Vec::with_capacity(9 + len);
            buf.push(ty::DATA);
            buf.extend_from_slice(&self.out_sent.to_be_bytes());
            buf.extend(self.out.range(from..from + len));
            out.push(buf);
            self.out_sent += len as u64;
        }
        if self.read_eof && !self.eof_sent && !self.eof_acked {
            self.eof_sent = true;
            out.push(own(&PipeFrame::Eof {
                offset: self.out_read,
            }));
        }
    }

    /// The socket gave bytes, or ended.
    pub fn on_read(&mut self, data: Option<Vec<u8>>, out: &mut Vec<Vec<u8>>) -> Step {
        match data {
            Some(d) => {
                self.out_read += d.len() as u64;
                self.out.extend(d);
            }
            None => self.read_eof = true,
        }
        self.pump(out);
        self.step()
    }

    /// The writer thread wrote `n` bytes.
    pub fn on_written(&mut self, n: usize, out: &mut Vec<Vec<u8>>) -> Step {
        self.in_written += n as u64;
        self.maybe_shut();
        out.push(self.ack_frame());
        self.step()
    }

    /// Everything before the other side's end is written: shut our write side.
    fn maybe_shut(&mut self) {
        if self.shut_write || self.in_eof != Some(self.in_written) {
            return;
        }
        if let Some(s) = &self.socket {
            let _ = s.writer.send(WriteCmd::Shutdown);
            self.shut_write = true;
        }
    }

    /// A frame from the other machine (either path).
    pub fn on_frame(&mut self, buf: &[u8], out: &mut Vec<Vec<u8>>) -> Step {
        let Some(f) = decode(buf) else {
            return Step::Fail("bad_frame");
        };
        match f {
            PipeFrame::Data { offset, data } => {
                let end = offset + data.len() as u64;
                if end <= self.in_recv {
                    // Sent again after a path change: acknowledge again.
                    out.push(self.ack_frame());
                    return Step::Continue;
                }
                let Some(new) = self
                    .in_recv
                    .checked_sub(offset)
                    .and_then(|skip| data.get(skip as usize..))
                else {
                    // A gap cannot happen: each path restarts at an
                    // acknowledged offset. Wait for the bytes to come again.
                    return Step::Continue;
                };
                if end.saturating_sub(self.in_written) > 2 * WINDOW {
                    return Step::Fail("window");
                }
                self.in_recv = end;
                match &self.socket {
                    Some(s) => {
                        let _ = s.writer.send(WriteCmd::Data(new.to_vec()));
                    }
                    None => self.early.push_back(new.to_vec()),
                }
            }
            PipeFrame::Ack { offset, eof } => {
                if offset > self.out_read {
                    return Step::Fail("bad_ack");
                }
                if offset > self.out_acked {
                    self.out.drain(..(offset - self.out_acked) as usize);
                    self.out_acked = offset;
                    self.out_sent = self.out_sent.max(offset);
                    self.credit.acked(offset);
                }
                if eof && self.read_eof && offset == self.out_read {
                    self.eof_acked = true;
                }
            }
            PipeFrame::Eof { offset } => {
                if offset < self.in_recv {
                    return Step::Fail("bad_eof");
                }
                if offset == self.in_recv {
                    if self.in_eof.is_none() {
                        self.in_eof = Some(offset);
                        self.maybe_shut();
                    }
                    if self.shut_write {
                        out.push(self.ack_frame());
                    }
                }
                // Past what arrived: bytes are still on the way, and the
                // end comes again after them on the next path change.
            }
            PipeFrame::Close { code } => {
                return Step::Fail(match code {
                    CloseCode::Closed => "remote_closed",
                    CloseCode::Error => "remote_error",
                });
            }
        }
        self.step()
    }

    fn step(&self) -> Step {
        if self.eof_acked && self.shut_write {
            Step::Done
        } else {
            Step::Continue
        }
    }
}

fn own(f: &PipeFrame<'_>) -> Vec<u8> {
    let mut buf = Vec::with_capacity(frame_len(f));
    encode(f, &mut buf);
    buf
}

/// The frame that tells the other side the pipe is over.
pub fn close_frame(code: CloseCode) -> Vec<u8> {
    own(&PipeFrame::Close { code })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pipe() -> Pipe {
        let (tx, _rx) = crossbeam_channel::unbounded();
        Pipe::new(PipeNotify::new(1, tx))
    }

    #[test]
    fn frames_round_trip_and_bad_ones_are_refused() {
        for f in [
            PipeFrame::Data {
                offset: 7,
                data: b"abc",
            },
            PipeFrame::Ack {
                offset: 9,
                eof: true,
            },
            PipeFrame::Eof { offset: 3 },
            PipeFrame::Close {
                code: CloseCode::Closed,
            },
        ] {
            let b = own(&f);
            assert_eq!(b.len(), frame_len(&f));
            assert_eq!(decode(&b), Some(f));
        }
        assert_eq!(decode(&[]), None);
        assert_eq!(
            decode(&[ty::DATA, 0, 0, 0, 0, 0, 0, 0, 0]),
            None,
            "data needs bytes"
        );
        let mut big = vec![ty::DATA; 9];
        big.resize(9 + CHUNK + 1, 0);
        assert_eq!(decode(&big), None);
        assert_eq!(decode(&[9, 0]), None);
    }

    /// Hand every frame of `from` to `to`, collecting `to`'s answers.
    fn deliver(to: &mut Pipe, frames: Vec<Vec<u8>>) -> Vec<Vec<u8>> {
        let mut out = Vec::new();
        for f in frames {
            assert_eq!(to.on_frame(&f, &mut out), Step::Continue);
        }
        out
    }

    #[test]
    fn a_path_change_sends_again_from_the_acknowledged_offset_and_the_receiver_drops_doubles() {
        let mut a = pipe();
        let mut b = pipe();
        let mut out = Vec::new();
        a.on_read(Some(b"hello ".to_vec()), &mut out);
        a.on_read(Some(b"world".to_vec()), &mut out);
        assert_eq!(out.len(), 2);
        // Only the first frame arrives before the path dies.
        let first = out.remove(0);
        deliver(&mut b, vec![first]);
        assert_eq!(
            b.early.iter().flatten().copied().collect::<Vec<_>>(),
            b"hello "
        );
        // No ack came back (nothing written yet): everything goes again.
        let mut again = Vec::new();
        a.resend(&mut again);
        assert_eq!(
            decode(&again[0]),
            Some(PipeFrame::Ack {
                offset: 0,
                eof: false
            })
        );
        assert_eq!(again.len(), 2);
        deliver(&mut b, again);
        assert_eq!(
            b.early.iter().flatten().copied().collect::<Vec<_>>(),
            b"hello world"
        );
        assert_eq!(b.in_recv, 11);
    }

    #[test]
    fn acks_release_bytes_and_both_ends_finish_after_eof() {
        let mut a = pipe();
        let mut b = pipe();
        let mut out = Vec::new();
        a.on_read(Some(b"abc".to_vec()), &mut out);
        a.on_read(None, &mut out);
        assert_eq!(decode(&out[1]), Some(PipeFrame::Eof { offset: 3 }));
        deliver(&mut b, out);
        // B has no socket yet; once written, it acknowledges with the end.
        b.in_written = 3;
        b.shut_write = true;
        let mut acks = Vec::new();
        assert_eq!(
            a.on_frame(&b.ack_frame(), &mut acks),
            Step::Continue,
            "B has not ended yet"
        );
        assert!(a.eof_acked);
        assert_eq!(a.out.len(), 0);
        // B's own end, acknowledged by A once written: done.
        let mut out = Vec::new();
        assert_eq!(
            a.on_frame(&own(&PipeFrame::Eof { offset: 0 }), &mut out),
            Step::Continue
        );
        a.shut_write = true;
        assert_eq!(a.step(), Step::Done);
    }

    #[test]
    fn protocol_breaks_fail_the_pipe() {
        let mut a = pipe();
        let mut out = Vec::new();
        assert_eq!(
            a.on_frame(
                &own(&PipeFrame::Ack {
                    offset: 5,
                    eof: false
                }),
                &mut out
            ),
            Step::Fail("bad_ack")
        );
        assert_eq!(a.on_frame(&[42], &mut out), Step::Fail("bad_frame"));
        assert_eq!(
            a.on_frame(&close_frame(CloseCode::Closed), &mut out),
            Step::Fail("remote_closed")
        );
        let flood = vec![0u8; CHUNK];
        let mut b = pipe();
        let mut offset = 0;
        let mut step = Step::Continue;
        while step == Step::Continue {
            step = b.on_frame(
                &own(&PipeFrame::Data {
                    offset,
                    data: &flood,
                }),
                &mut out,
            );
            offset += CHUNK as u64;
        }
        assert_eq!(step, Step::Fail("window"));
    }
}
