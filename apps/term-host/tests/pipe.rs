//! Byte pipes between two daemons, as two machines of one account use them
//! for SSH: the test plays both agents, forwarding relay frames and the
//! WebRTC signals between the two control sockets. The calling daemon
//! offers a door that the test joins as `tunelo connect` would; the daemon
//! called connects to a local echo server standing in for sshd.
#![cfg(unix)]

mod common;

use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use common::*;
use serde_json::{json, Value};
use tunelo_term_host::client::{AgentClient, CallError};

const CONN: u32 = 41;

/// Echoes every byte, then shuts its write side once the client did.
fn echo_server() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().expect("addr").port();
    thread::spawn(move || {
        for s in listener.incoming().flatten() {
            thread::spawn(move || {
                let mut r = s.try_clone().expect("clone");
                let mut w = s;
                w.write_all(b"SSH-2.0-test\r\n").expect("banner");
                let _ = std::io::copy(&mut r, &mut w);
                let _ = w.shutdown(Shutdown::Write);
            });
        }
    });
    port
}

/// A port nothing listens on.
fn closed_port() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").expect("bind");
    l.local_addr().expect("addr").port()
}

/// Both agents: relay frames and signals between the two daemons.
struct Bridge {
    a: AgentClient,
    b: AgentClient,
    /// One command at a time per agent (`call` drops replies not its own).
    calls: Arc<Mutex<()>>,
    /// Signals are held while false (the direct path cannot open).
    signals: Arc<AtomicBool>,
    /// A's pipe is open: until then B's frames wait, as the agent keeps them.
    a_open: Arc<AtomicBool>,
    events: Arc<Mutex<Vec<(char, Value)>>>,
    stop: Arc<AtomicBool>,
}

impl Bridge {
    fn new(a: AgentClient, b: AgentClient, signals: bool) -> Bridge {
        let bridge = Bridge {
            a,
            b,
            calls: Arc::default(),
            signals: Arc::new(AtomicBool::new(signals)),
            a_open: Arc::default(),
            events: Arc::default(),
            stop: Arc::default(),
        };
        let always = Arc::new(AtomicBool::new(true));
        for (from, to, gate) in [
            (&bridge.a, &bridge.b, always),
            (&bridge.b, &bridge.a, bridge.a_open.clone()),
        ] {
            let rx = from.relay_frames(CONN);
            let to = to.clone();
            let stop = bridge.stop.clone();
            thread::spawn(move || {
                let mut waiting = Vec::new();
                while !stop.load(Ordering::Relaxed) {
                    if let Ok(f) = rx.recv_timeout(Duration::from_millis(10)) {
                        waiting.push(f);
                    }
                    if gate.load(Ordering::Relaxed) {
                        for f in waiting.drain(..) {
                            let _ = to.send_relay(CONN, &f);
                        }
                    }
                }
            });
        }
        let (a, b) = (bridge.a.clone(), bridge.b.clone());
        let (calls, signals, events, stop) = (
            bridge.calls.clone(),
            bridge.signals.clone(),
            bridge.events.clone(),
            bridge.stop.clone(),
        );
        thread::spawn(move || {
            let mut held: Vec<(char, Value)> = Vec::new();
            while !stop.load(Ordering::Relaxed) {
                for (side, agent) in [('A', &a), ('B', &b)] {
                    if let Some(e) = agent.next_event(Duration::from_millis(10)) {
                        events.lock().expect("events").push((side, e.clone()));
                        if e["event"] == "signal" && e["kind"] != "end" {
                            held.push((side, e));
                        }
                    }
                }
                if !signals.load(Ordering::Relaxed) {
                    continue;
                }
                for (side, e) in held.drain(..) {
                    let to = if side == 'A' { &b } else { &a };
                    let mut p = json!({ "conn": CONN, "kind": e["kind"] });
                    for k in ["sdp", "candidate"] {
                        if let Some(v) = e.get(k) {
                            p[k] = v.clone();
                        }
                    }
                    let _g = calls.lock().expect("calls");
                    let _ = to.call("signal", p);
                }
            }
        });
        bridge
    }

    fn call(&self, side: char, cmd: &str, params: Value) -> Result<Value, CallError> {
        let _g = self.calls.lock().expect("calls");
        let agent = if side == 'A' { &self.a } else { &self.b };
        agent.call(cmd, params)
    }

    fn event(&self, timeout: Duration, pred: impl Fn(char, &Value) -> bool) -> Option<Value> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if let Some((_, e)) = self
                .events
                .lock()
                .expect("events")
                .iter()
                .find(|(s, e)| pred(*s, e))
            {
                return Some(e.clone());
            }
            thread::sleep(Duration::from_millis(20));
        }
        None
    }

    fn closed(&self, side: char) -> Value {
        self.event(T, |s, e| s == side && e["event"] == "pipe_closed")
            .unwrap_or_else(|| panic!("{side}: no pipe_closed"))
    }

    /// B connects to `port`, A opens its door (and offers when `direct`);
    /// returns the stream `tunelo connect` would hold.
    fn open(&self, port: u16, direct: bool) -> TcpStream {
        self.a_open.store(false, Ordering::Relaxed);
        self.call(
            'B',
            "pipe_open",
            json!({ "conn": CONN, "role": "answer", "port": port }),
        )
        .expect("B opens");
        let door = self
            .call(
                'A',
                "pipe_open",
                json!({ "conn": CONN, "role": "offer", "direct": direct }),
            )
            .expect("A opens");
        self.a_open.store(true, Ordering::Relaxed);
        let mut s = TcpStream::connect(("127.0.0.1", door["port"].as_u64().expect("port") as u16))
            .expect("door");
        s.write_all(format!("{}\n", door["token"].as_str().expect("token")).as_bytes())
            .expect("token");
        s
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

fn daemons() -> (TestDaemon, TestDaemon) {
    (TestDaemon::start(), TestDaemon::start())
}

/// Send `data` and read everything back until the far end shuts; the
/// banner comes first.
fn round_trip(s: TcpStream, data: Vec<u8>, during: impl FnOnce()) -> Vec<u8> {
    let mut w = s.try_clone().expect("clone");
    let writer = thread::spawn(move || {
        for chunk in data.chunks(200 * 1024) {
            w.write_all(chunk).expect("write");
            // Paced a little so a path change lands mid-stream.
            thread::sleep(Duration::from_millis(5));
        }
        w.shutdown(Shutdown::Write).expect("half-close");
    });
    during();
    let mut r = s;
    r.set_read_timeout(Some(Duration::from_secs(30)))
        .expect("timeout");
    let mut got = Vec::new();
    r.read_to_end(&mut got).expect("read back");
    writer.join().expect("writer");
    got
}

fn payload(n: usize) -> Vec<u8> {
    (0..n).map(|i| (i * 31 + i / 7) as u8).collect()
}

fn expected(data: &[u8]) -> Vec<u8> {
    let mut e = b"SSH-2.0-test\r\n".to_vec();
    e.extend_from_slice(data);
    e
}

#[test]
fn relay_only_carries_both_ways_with_a_half_close() {
    let (da, db) = daemons();
    let bridge = Bridge::new(da.agent().0, db.agent().0, true);
    let s = bridge.open(echo_server(), false);
    let data = payload(8 * 1024 * 1024);
    let got = round_trip(s, data.clone(), || {});
    assert!(
        got == expected(&data),
        "bytes differ ({} vs {})",
        got.len(),
        data.len() + 14
    );
    for side in ['A', 'B'] {
        let c = bridge.closed(side);
        assert_eq!(c["reason"], "done", "{side}: {c}");
        assert_eq!(c["direct"], false);
    }
    let b = bridge.closed('B');
    assert_eq!(b["bytesIn"], data.len() as u64);
    assert_eq!(b["bytesOut"], data.len() as u64 + 14);
}

#[test]
fn the_direct_path_takes_over_mid_stream_and_gives_back_to_the_relay() {
    let (da, db) = daemons();
    let bridge = Bridge::new(da.agent().0, db.agent().0, false);
    let s = bridge.open(echo_server(), true);
    let data = payload(24 * 1024 * 1024);
    let got = round_trip(s, data.clone(), || {
        // Some bytes on the relay first, then the direct path opens.
        thread::sleep(Duration::from_millis(150));
        bridge.signals.store(true, Ordering::Relaxed);
        bridge
            .event(T, |s, e| {
                s == 'A' && e["event"] == "pipe_state" && e["state"] == "direct"
            })
            .expect("A goes direct");
        bridge
            .event(T, |s, e| {
                s == 'B' && e["event"] == "pipe_state" && e["state"] == "direct"
            })
            .expect("B goes direct");
        thread::sleep(Duration::from_millis(100));
        // The direct path ends: both fall back to the relay.
        bridge
            .call('A', "signal", json!({ "conn": CONN, "kind": "end" }))
            .expect("end");
        bridge
            .event(T, |s, e| {
                s == 'B' && e["event"] == "pipe_state" && e["state"] == "relay"
            })
            .expect("B back on the relay");
    });
    assert!(
        got == expected(&data),
        "bytes differ ({} vs {})",
        got.len(),
        data.len() + 14
    );
    let b = bridge.closed('B');
    assert_eq!(
        (b["reason"].clone(), b["direct"].clone()),
        (json!("done"), json!(true))
    );
}

#[test]
fn a_direct_pipe_ends_cleanly() {
    let (da, db) = daemons();
    let bridge = Bridge::new(da.agent().0, db.agent().0, true);
    let s = bridge.open(echo_server(), true);
    bridge
        .event(T, |s, e| {
            s == 'A' && e["event"] == "pipe_state" && e["state"] == "direct"
        })
        .expect("direct");
    let data = payload(4 * 1024 * 1024);
    let got = round_trip(s, data.clone(), || {});
    assert!(got == expected(&data));
    let a = bridge.closed('A');
    assert_eq!(
        (a["reason"].clone(), a["state"].clone()),
        (json!("done"), json!("direct"))
    );
}

#[test]
fn refusals_and_closes() {
    let (da, db) = daemons();
    let bridge = Bridge::new(da.agent().0, db.agent().0, true);
    // Nothing listens on the port of the machine called.
    let e = bridge
        .call(
            'B',
            "pipe_open",
            json!({ "conn": CONN, "role": "answer", "port": closed_port() }),
        )
        .expect_err("no server");
    assert_eq!(e.code, "connect_failed");
    assert_eq!(bridge.closed('B')["reason"], "connect_failed");
    // The pipe id is free again; a wrong token closes the door.
    bridge.events.lock().expect("events").clear();
    let door = bridge
        .call(
            'A',
            "pipe_open",
            json!({ "conn": CONN, "role": "offer", "direct": false }),
        )
        .expect("A opens");
    let mut s = TcpStream::connect(("127.0.0.1", door["port"].as_u64().expect("port") as u16))
        .expect("door");
    s.write_all(format!("{}\n", "0".repeat(64)).as_bytes())
        .expect("token");
    let mut rest = Vec::new();
    let _ = s.read_to_end(&mut rest);
    assert_eq!(bridge.closed('A')["reason"], "door");

    // Closing one side closes the other, and both sockets end.
    bridge.events.lock().expect("events").clear();
    let mut s = bridge.open(echo_server(), false);
    let mut banner = [0u8; 14];
    s.set_read_timeout(Some(T)).expect("timeout");
    s.read_exact(&mut banner).expect("banner");
    bridge
        .call('B', "pipe_close", json!({ "conn": CONN }))
        .expect("close");
    assert_eq!(bridge.closed('B')["reason"], "closed");
    assert_eq!(bridge.closed('A')["reason"], "remote_closed");
    s.set_read_timeout(Some(T)).expect("timeout");
    let mut rest = Vec::new();
    let _ = s.read_to_end(&mut rest);
    assert!(rest.is_empty());
    // Commands of terminal connections and pipes stay apart.
    let e = bridge
        .call('A', "pipe_open", json!({ "conn": CONN, "role": "answer" }))
        .expect_err("answer needs a port");
    assert_eq!(e.code, "bad_request");
    let e = bridge
        .call(
            'A',
            "signal",
            json!({ "conn": 9, "kind": "answer", "sdp": "v=0" }),
        )
        .expect_err("no such conn");
    assert_eq!(e.code, "no_such_conn");
}
