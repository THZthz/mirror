//! Host-only UDP ICE and two viewer-created, ordered SCTP streams.
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use bytes::Bytes;
use futures_util::{Sink, sink, stream};
use rtc_ice::{mdns::MulticastDnsMode, network_type::NetworkType};
use tokio::sync::{mpsc, oneshot};
use webrtc::data_channel::{DataChannel, DataChannelEvent, RTCDataChannelState};
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCConfigurationBuilder,
    RTCIceCandidateInit, RTCIceGatheringState, RTCPeerConnectionIceEvent, RTCPeerConnectionState,
    SettingEngineBuilder,
};

use super::chunk::{ChunkReassembler, chunk_message};
use super::{
    ControlQueue, Incoming, Session, SessionEnd, SessionWriter, VIDEO_HIGH_WATER, VideoQueue,
    WriterExit, run_control_writer, run_session, run_video_writer,
};
use crate::config::Config;

type Channel = Arc<dyn DataChannel>;

pub(crate) enum PeerEvent {
    Candidate(RTCIceCandidateInit),
    Complete,
    Channel(Channel),
    Failed,
}

struct Events(mpsc::Sender<PeerEvent>);

impl Events {
    fn publish(&self, event: PeerEvent) {
        // Callbacks run on the peer driver. Never wait for signaling to drain the
        // queue while it may be waiting for that same driver to process an SDP.
        let event = if self.0.capacity() <= 1 {
            PeerEvent::Failed
        } else {
            event
        };
        let _ = self.0.try_send(event);
    }
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Events {
    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        let event = event
            .candidate
            .to_json()
            .map_or(PeerEvent::Failed, PeerEvent::Candidate);
        self.publish(event);
    }

    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            self.publish(PeerEvent::Complete);
        }
    }

    async fn on_data_channel(&self, channel: Channel) {
        self.publish(PeerEvent::Channel(channel));
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        if matches!(
            state,
            RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed
        ) {
            self.publish(PeerEvent::Failed);
        }
    }
}

pub(crate) async fn new_peer(
    config: &Config,
) -> webrtc::error::Result<(impl PeerConnection, mpsc::Receiver<PeerEvent>)> {
    let (min, max) = config
        .rtc_udp_port_min
        .zip(config.rtc_udp_port_max)
        .unwrap_or((0, 0));
    let first = rand::random_range(min..=max);
    let mut ports = (first..=max).chain(min..first).peekable();
    // Bind the actual peer sockets, without checking and releasing a port first.
    loop {
        let (tx, rx) = mpsc::channel(128);
        let port = ports.next().expect("nonempty validated UDP range");
        let mut addresses = vec![
            SocketAddr::from((Ipv4Addr::UNSPECIFIED, port)),
            SocketAddr::from((Ipv6Addr::UNSPECIFIED, port)),
        ];
        let loopback = config.synthetic && config.bind.ip().is_loopback();
        if loopback {
            addresses.push(SocketAddr::from((Ipv4Addr::LOCALHOST, port)));
        }
        let settings = SettingEngineBuilder::new()
            .with_network_types(vec![NetworkType::Udp4, NetworkType::Udp6])
            .with_ip_filter(|ip| !ip.is_unspecified())
            .with_multicast_dns_mode(MulticastDnsMode::QueryOnly)
            .with_include_loopback_candidate(loopback)
            .build();
        let peer = PeerConnectionBuilder::new()
            .with_configuration(
                RTCConfigurationBuilder::default()
                    .with_ice_servers(vec![])
                    .build(),
            )
            .with_setting_engine(settings)
            .with_udp_addrs(addresses)
            .with_handler(Arc::new(Events(tx)))
            .with_data_channel_send_buffer_limit(VIDEO_HIGH_WATER)
            .build()
            .await;
        match peer {
            Ok(pc) => return Ok((pc, rx)),
            Err(err) if ports.peek().is_none() => return Err(err),
            Err(_) => tokio::task::yield_now().await,
        }
    }
}

pub(crate) struct Channels {
    control: Channel,
    video: Channel,
}

impl Channels {
    pub(crate) async fn open(first: Channel, second: Channel) -> Result<Self, String> {
        let (a, b) = tokio::try_join!(open_label(&first), open_label(&second))?;
        match (a.as_str(), b.as_str()) {
            ("control", "video") => Ok(Self {
                control: first,
                video: second,
            }),
            ("video", "control") => Ok(Self {
                control: second,
                video: first,
            }),
            _ => Err("expected one control and one video channel".into()),
        }
    }

    pub(crate) async fn stream(self, session: Session, closed: oneshot::Sender<SessionEnd>) {
        let reader = stream::try_unfold(
            (
                self.control.clone(),
                ChunkReassembler::new(super::MAX_CONTROL_BYTES),
            ),
            |(control, mut chunks)| async move {
                loop {
                    match control.poll().await {
                        Some(DataChannelEvent::OnMessage(msg)) if !msg.is_string => {
                            if let Some(data) =
                                chunks.push(msg.data.freeze()).map_err(|e| e.to_string())?
                            {
                                return Ok(Some((Incoming::Data(data), (control, chunks))));
                            }
                        }
                        Some(DataChannelEvent::OnMessage(_)) => {
                            return Err("expected binary control".to_owned());
                        }
                        Some(
                            DataChannelEvent::OnClose
                            | DataChannelEvent::OnClosing
                            | DataChannelEvent::OnError,
                        )
                        | None => return Ok(None),
                        _ => {}
                    }
                }
            },
        );
        run_session(
            Box::pin(reader),
            RtcWriter {
                channels: self,
                closed,
            },
            session,
        )
        .await;
    }
}

async fn open_label(dc: &Channel) -> Result<String, String> {
    let (label, ordered, lifetime, retries, state) = tokio::try_join!(
        dc.label(),
        dc.ordered(),
        dc.max_packet_life_time(),
        dc.max_retransmits(),
        dc.ready_state()
    )
    .map_err(|e| e.to_string())?;
    if !ordered || lifetime.is_some() || retries.is_some() {
        return Err("both channels must be reliable and ordered".into());
    }
    if state != RTCDataChannelState::Open
        && !matches!(dc.poll().await, Some(DataChannelEvent::OnOpen))
    {
        return Err("data channel closed before opening".into());
    }
    Ok(label)
}

struct RtcWriter {
    channels: Channels,
    closed: oneshot::Sender<SessionEnd>,
}

impl SessionWriter for RtcWriter {
    async fn write(
        &mut self,
        control: ControlQueue,
        video: VideoQueue,
        ready: oneshot::Sender<()>,
    ) -> WriterExit {
        let mut control_sink = std::pin::pin!(channel_sink(self.channels.control.clone(), None));
        let mut video_sink = std::pin::pin!(channel_sink(
            self.channels.video.clone(),
            Some(video.buffered_bytes.clone())
        ));
        let profile = video.generation.clone();
        let _ = ready.send(());
        tokio::select! {
            result = run_control_writer(&mut control_sink, control, profile) => result,
            result = run_video_writer(&mut video_sink, None, video) => result,
            _ = async {
                while let Some(event) = self.channels.video.poll().await {
                    if matches!(event, DataChannelEvent::OnMessage(_) | DataChannelEvent::OnClose | DataChannelEvent::OnClosing | DataChannelEvent::OnError) {
                        break;
                    }
                }
            } => ("video_disconnected", None),
        }
    }

    async fn close(self, reason: SessionEnd) {
        // Give the peer a bounded opportunity to acknowledge both SCTP stream resets.
        let _ = tokio::time::timeout(std::time::Duration::from_millis(250), async {
            tokio::join!(
                close_channel(&*self.channels.control),
                close_channel(&*self.channels.video)
            );
        })
        .await;
        let _ = self.closed.send(reason);
    }
}

async fn close_channel(channel: &dyn DataChannel) {
    if channel.close().await.is_ok() {
        while let Some(event) = channel.poll().await {
            if matches!(event, DataChannelEvent::OnClose | DataChannelEvent::OnError) {
                break;
            }
        }
    }
}

fn channel_sink(
    channel: Channel,
    buffered: Option<Arc<AtomicUsize>>,
) -> impl Sink<Bytes, Error = String> {
    sink::unfold(
        (channel, buffered, 0u32),
        |(dc, buffered, id), data: Bytes| async move {
            let chunks = chunk_message(id, &data);
            if chunks.is_empty() {
                return Err("invalid data channel message size".to_owned());
            }
            for chunk in chunks {
                // send() enforces the peer's per-channel SCTP limit. Publish pressure
                // even on the final chunk, when no subsequent send may observe the drain.
                dc.send(chunk.into()).await.map_err(|e| e.to_string())?;
                if let Some(bytes) = &buffered {
                    let pending = dc.outstanding_bytes().await.map_err(|e| e.to_string())?;
                    bytes.store(pending, Ordering::Relaxed);
                    if pending >= VIDEO_HIGH_WATER {
                        dc.writable().await.map_err(|e| e.to_string())?;
                        bytes.store(
                            dc.outstanding_bytes().await.map_err(|e| e.to_string())?,
                            Ordering::Relaxed,
                        );
                    }
                }
            }
            Ok((dc, buffered, id.wrapping_add(1)))
        },
    )
}
