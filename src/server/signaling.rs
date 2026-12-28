//! Authenticated, single-offer signaling. The WebSocket owns the lifetime of the peer.
use std::net::IpAddr;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket};
use serde::{Deserialize, Serialize};
use bytes::Bytes;
use tokio::sync::{mpsc, oneshot};
use tokio::time::{Instant, MissedTickBehavior, interval_at, sleep_until, timeout};
use webrtc::peer_connection::{PeerConnection, RTCIceCandidateInit, RTCSessionDescription};

use crate::config::Config;
use crate::transport::rtc::{self, Channels, PeerEvent};
use crate::transport::{Session, SessionEnd, ws::close_frame};

const MAX_CANDIDATES: usize = 128;
const MAX_SIGNAL_BYTES: usize = 64 * 1024;
/// Keep the signaling WebSocket alive through idle proxies/tunnels while media flows over WebRTC.
const SIGNAL_PING_INTERVAL: Duration = Duration::from_secs(25);

#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Signal {
    Offer {
        sdp: String,
    },
    Answer {
        sdp: String,
    },
    IceCandidate {
        candidate: String,
        #[serde(rename = "sdpMid")]
        sdp_mid: Option<String>,
        #[serde(rename = "sdpMLineIndex")]
        sdp_mline_index: Option<u16>,
    },
    IceComplete,
    Error {
        message: String,
    },
}

async fn send(socket: &mut WebSocket, signal: Signal) -> Result<(), SessionEnd> {
    let json = serde_json::to_string(&signal).expect("serializable signaling message");
    socket
        .send(Message::Text(json.into()))
        .await
        .map_err(|_| SessionEnd::Closed)
}

async fn receive(socket: &mut WebSocket) -> Result<Signal, SessionEnd> {
    loop {
        match socket.recv().await {
            Some(Ok(Message::Text(text))) if text.len() <= MAX_SIGNAL_BYTES => {
                return serde_json::from_str(text.as_str())
                    .map_err(|_| SessionEnd::Failed("invalid signaling JSON".into()));
            }
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return Err(SessionEnd::Closed),
            _ => {
                return Err(SessionEnd::Failed(
                    "expected a signaling text message of at most 64 KiB".into(),
                ));
            }
        }
    }
}

/// Browsers can gather ICE-TCP alongside UDP. Skip TCP and never pass a non-host
/// candidate or a name requiring unicast DNS to the peer.
fn udp_host(candidate: &str) -> Result<bool, SessionEnd> {
    let bad = || SessionEnd::Failed("expected a host ICE candidate".into());
    if !candidate.starts_with("candidate:") || candidate.contains(['\r', '\n']) {
        return Err(bad());
    }
    let mut fields = candidate.split_ascii_whitespace();
    let protocol = fields.nth(2).ok_or_else(bad)?;
    let address = fields.nth(1).ok_or_else(bad)?;
    if fields.nth(1) != Some("typ") || fields.next() != Some("host") {
        return Err(bad());
    }
    if protocol.eq_ignore_ascii_case("tcp") {
        return Ok(false);
    }
    let ip = address
        .parse::<IpAddr>()
        .is_ok_and(|ip| !ip.is_multicast() && !ip.is_unspecified());
    let mdns = address.strip_suffix(".local").is_some_and(|name| {
        (1..=63).contains(&name.len())
            && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    });
    if protocol.eq_ignore_ascii_case("udp") && (ip || mdns) {
        Ok(true)
    } else {
        Err(bad())
    }
}

fn host_offer(sdp: &str, count: &mut usize) -> Result<String, SessionEnd> {
    let mut offer = String::with_capacity(sdp.len());
    let mut application = false;
    for line in sdp.lines().map(str::trim) {
        if line.starts_with("m=") {
            if application || !line.starts_with("m=application ") {
                return Err(SessionEnd::Failed(
                    "expected one data channel media section".into(),
                ));
            }
            application = true;
        }
        if let Some(candidate) = line.strip_prefix("a=")
            && candidate.starts_with("candidate:")
        {
            *count += 1;
            if *count > MAX_CANDIDATES {
                return Err(SessionEnd::Failed("too many ICE candidates".into()));
            }
            if !udp_host(candidate)? {
                continue;
            }
        }
        offer.push_str(line);
        offer.push_str("\r\n");
    }
    if !application {
        return Err(SessionEnd::Failed(
            "missing data channel media section".into(),
        ));
    }
    Ok(offer)
}

fn rtc_error(error: webrtc::error::Error) -> SessionEnd {
    tracing::warn!(%error, "WebRTC negotiation failed");
    SessionEnd::Failed("WebRTC negotiation failed".into())
}

async fn exchange(
    socket: &mut WebSocket,
    pc: &impl PeerConnection,
    mut events: mpsc::Receiver<PeerEvent>,
    ready: oneshot::Sender<Channels>,
) -> Result<(), SessionEnd> {
    let Signal::Offer { sdp } = receive(socket).await? else {
        return Err(SessionEnd::Failed("expected an SDP offer first".into()));
    };
    let mut count = 0;
    let sdp = host_offer(&sdp, &mut count)?;
    let mid = sdp
        .lines()
        .find_map(|line| line.strip_prefix("a=mid:"))
        .map(str::to_owned);
    let offer = RTCSessionDescription::offer(sdp).map_err(rtc_error)?;
    pc.set_remote_description(offer).await.map_err(rtc_error)?;
    let answer = pc.create_answer(None).await.map_err(rtc_error)?;
    let sdp = answer.sdp.clone();
    pc.set_local_description(answer).await.map_err(rtc_error)?;
    send(socket, Signal::Answer { sdp }).await?;

    let mut first = None;
    let mut ready = Some(ready);
    let mut complete = false;
    let mut local_candidates = 0usize;
    let mut ping = interval_at(Instant::now() + SIGNAL_PING_INTERVAL, SIGNAL_PING_INTERVAL);
    ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = ping.tick() => {
                socket
                    .send(Message::Ping(Bytes::new()))
                    .await
                    .map_err(|_| SessionEnd::Closed)?;
            }
            event = events.recv() => match event {
                Some(PeerEvent::Candidate(ice)) => match udp_host(&ice.candidate) {
                    Ok(true) => {
                        local_candidates += 1;
                        send(socket, Signal::IceCandidate {
                            candidate: ice.candidate, sdp_mid: mid.clone(), sdp_mline_index: Some(0),
                        }).await?;
                    }
                    Ok(false) => {}
                    Err(_) => {
                        tracing::debug!(candidate = %ice.candidate, "ignoring non-host local ICE candidate");
                    }
                }
                Some(PeerEvent::Complete) => {
                    tracing::debug!(local_candidates, remote_candidates = count, "WebRTC local ICE gathering complete");
                    send(socket, Signal::IceComplete).await?;
                }
                Some(PeerEvent::Channel(dc)) => {
                    if ready.is_none() {
                        return Err(SessionEnd::Failed("unexpected additional data channel".into()));
                    }
                    if let Some(previous) = first.take() {
                        let channels = Channels::open(previous, dc).await.map_err(SessionEnd::Failed)?;
                        ready.take().unwrap().send(channels).map_err(|_| SessionEnd::Closed)?;
                    } else {
                        first = Some(dc);
                    }
                }
                Some(PeerEvent::Failed) | None => return Err(SessionEnd::Failed("WebRTC peer failed".into())),
            },
            message = receive(socket) => match message? {
                Signal::IceCandidate {candidate, sdp_mid, sdp_mline_index} if !complete => {
                    count += 1;
                    if count > MAX_CANDIDATES {
                        return Err(SessionEnd::Failed("too many ICE candidates".into()));
                    }
                    if udp_host(&candidate)? {
                        pc.add_ice_candidate(RTCIceCandidateInit {
                            candidate, sdp_mid, sdp_mline_index, ..Default::default()
                        }).await.map_err(rtc_error)?;
                    }
                }
                Signal::IceComplete => complete = true,
                _ => return Err(SessionEnd::Failed("unexpected signaling message".into())),
            }
        }
    }
}

async fn serve(
    mut socket: WebSocket,
    pc: &impl PeerConnection,
    events: mpsc::Receiver<PeerEvent>,
    session: Session,
    deadline: Instant,
) {
    let input = session.input.clone();
    let (ready, opened) = oneshot::channel::<Channels>();
    let (closed, end) = oneshot::channel();
    let stream = async move {
        tokio::select! {
            biased;
            _ = session.input.cancelled() => { let _ = closed.send(SessionEnd::Preempted); }
            _ = sleep_until(deadline) => {
                let _ = closed.send(SessionEnd::Failed("WebRTC connection timed out".into()));
            }
            result = opened => {
                if let Ok(channels) = result {
                    channels.stream(session, closed).await;
                }
            }
        }
    };
    let signal = async {
        let reason = tokio::select! {
            biased;
            reason = end => reason.unwrap_or(SessionEnd::Closed),
            result = exchange(&mut socket, pc, events, ready) => {
                input.revoke();
                result.err().unwrap_or(SessionEnd::Closed)
            }
        };
        // Release UDP and notify the browser even while the capture thread is winding down.
        let (closed, _) = tokio::join!(pc.close(), finish(socket, reason));
        if let Err(error) = closed {
            tracing::debug!(%error, "WebRTC peer close failed");
        }
    };
    tokio::join!(stream, signal);
}

pub(super) async fn run(socket: WebSocket, config: &Config, session: Session) {
    let deadline = Instant::now() + Duration::from_millis(config.rtc_timeout_ms);
    let peer = tokio::select! {
        biased;
        _ = session.input.cancelled() => Err(SessionEnd::Preempted),
        _ = sleep_until(deadline) => Err(SessionEnd::Failed("WebRTC connection timed out".into())),
        peer = rtc::new_peer(config) => peer.map_err(rtc_error),
    };
    match peer {
        Ok((pc, events)) => serve(socket, &pc, events, session, deadline).await,
        Err(end) => finish(socket, end).await,
    }
}

async fn finish(mut socket: WebSocket, end: SessionEnd) {
    match &end {
        SessionEnd::Failed(message) => tracing::warn!(reason = %message, "WebRTC session failed"),
        SessionEnd::Preempted => tracing::info!("WebRTC session preempted"),
        SessionEnd::Closed => tracing::info!("WebRTC signaling session closed"),
    }
    let _ = timeout(Duration::from_millis(500), async {
        if let SessionEnd::Failed(message) = &end {
            let _ = send(
                &mut socket,
                Signal::Error {
                    message: message.clone(),
                },
            )
            .await;
        }
        let _ = socket.send(Message::Close(Some(close_frame(end)))).await;
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidates_have_browser_field_names_and_allow_nullable_mid() {
        let json = r#"{"type":"ice_candidate","candidate":"candidate:1 1 UDP 1 192.168.1.2 1234 typ host","sdpMid":null,"sdpMLineIndex":0}"#;
        let signal: Signal = serde_json::from_str(json).unwrap();
        assert_eq!(serde_json::to_string(&signal).unwrap(), json);
        assert_eq!(
            serde_json::to_string(&Signal::IceComplete).unwrap(),
            r#"{"type":"ice_complete"}"#
        );
    }

    #[test]
    fn accepts_lan_global_ipv6_and_browser_mdns() {
        for addr in [
            "192.168.1.10",
            "2001:db8::5",
            "ec7389ac-1da5-4daa-a133-888877776666.local",
        ] {
            assert!(matches!(
                udp_host(&format!(
                    "candidate:1 1 udp 100 {addr} 23456 typ host generation 0"
                )),
                Ok(true)
            ));
        }
    }

    #[test]
    fn checks_embedded_candidates_and_filters_out_tcp() {
        let offer = "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
        for candidate in [
            "candidate:1 1 udp 1 10.0.0.1 1234 typ srflx",
            "candidate:1 1 udp 1 10.0.0.1 1234 typ relay",
            "candidate:1 1 udp 1 example.com 1234 typ host",
            "candidate:1 1 udp 1 224.0.0.1 1234 typ host",
            "candidate:1 1 udp",
        ] {
            assert!(udp_host(candidate).is_err());
            assert!(host_offer(&format!("{offer}a={candidate}\r\n"), &mut 0).is_err());
        }
        let tcp = "a=candidate:1 1 tcp 1 10.0.0.1 9 typ host tcptype active\r\n";
        assert_eq!(
            host_offer(&format!("{offer}{tcp}"), &mut 0).ok().as_deref(),
            Some(offer)
        );
        assert!(host_offer(&format!("{offer}{offer}"), &mut 0).is_err());
    }
}
