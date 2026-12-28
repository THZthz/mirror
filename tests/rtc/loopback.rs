use super::*;
use mirror::capture::FrameBuffer;
use mirror::transport::chunk::{ChunkReassembler, chunk_message};
use rand::{RngCore, SeedableRng};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use webrtc::data_channel::{DataChannel, DataChannelEvent, RTCDataChannelState};
use webrtc::peer_connection::{
    PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler, RTCIceCandidateInit,
    RTCIceGatheringState, RTCPeerConnectionIceEvent, RTCSessionDescription, SettingEngineBuilder,
};

struct Candidates(mpsc::UnboundedSender<Option<RTCIceCandidateInit>>);

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Candidates {
    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        let _ = self.0.send(Some(event.candidate.to_json().unwrap()));
    }

    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.0.send(None);
        }
    }
}

struct Client {
    pc: Box<dyn PeerConnection>,
    signaling: ClientSocket,
    control: Arc<dyn DataChannel>,
    video: Arc<dyn DataChannel>,
    id: u32,
}

async fn signal(ws: &mut ClientSocket, value: Value) {
    ws.send(WsMessage::Text(value.to_string().into()))
        .await
        .unwrap();
}

async fn next_signal(ws: &mut ClientSocket) -> Value {
    let msg = ws.next().await.unwrap().unwrap();
    let WsMessage::Text(text) = msg else {
        panic!("expected signaling JSON, got {msg:?}")
    };
    serde_json::from_str(text.as_str()).unwrap()
}

impl Client {
    async fn connect(addr: SocketAddr, cookie: &str, ports: std::ops::RangeInclusive<u16>) -> Self {
        let (tx, mut candidates) = mpsc::unbounded_channel();
        let pc = PeerConnectionBuilder::new()
            .with_udp_addrs(vec!["127.0.0.1:0"])
            .with_setting_engine(
                SettingEngineBuilder::new()
                    .with_include_loopback_candidate(true)
                    .build(),
            )
            .with_handler(Arc::new(Candidates(tx)))
            .build()
            .await
            .unwrap();
        let control = pc.create_data_channel("control", None).await.unwrap();
        let video = pc.create_data_channel("video", None).await.unwrap();
        let mut ws = connect_path(
            addr,
            cookie,
            "/ws/rtc?viewer=d8c11f85-8b97-4f29-9992-269ee6369d7a",
        )
        .await;
        let offer = pc.create_offer(None).await.unwrap();
        pc.set_local_description(offer.clone()).await.unwrap();
        signal(&mut ws, json!({"type":"offer","sdp":offer.sdp})).await;
        while let Some(ice) = candidates.recv().await.unwrap() {
            signal(
                &mut ws,
                json!({
                    "type":"ice_candidate", "candidate":ice.candidate,
                    "sdpMid":"0", "sdpMLineIndex":0
                }),
            )
            .await;
        }
        signal(&mut ws, json!({"type":"ice_complete"})).await;
        let answer = next_signal(&mut ws).await;
        assert_eq!(answer["type"], "answer", "{answer}");
        pc.set_remote_description(
            RTCSessionDescription::answer(answer["sdp"].as_str().unwrap().to_owned()).unwrap(),
        )
        .await
        .unwrap();
        let mut loopback = false;
        loop {
            let event = next_signal(&mut ws).await;
            match event["type"].as_str() {
                Some("ice_candidate") => {
                    let candidate = event["candidate"].as_str().unwrap();
                    assert!(candidate.contains(" typ host"));
                    assert_eq!(event["sdpMLineIndex"], 0);
                    let mut fields = candidate.split_ascii_whitespace();
                    let address = fields.nth(4).unwrap();
                    let port = fields.next().unwrap().parse::<u16>().unwrap();
                    assert!(ports.contains(&port), "unexpected host port {port}");
                    if address == "127.0.0.1" {
                        loopback = true;
                        pc.add_ice_candidate(RTCIceCandidateInit {
                            candidate: candidate.into(),
                            sdp_mid: event["sdpMid"].as_str().map(str::to_owned),
                            sdp_mline_index: Some(0),
                            ..Default::default()
                        })
                        .await
                        .unwrap();
                    }
                }
                Some("ice_complete") => break,
                _ => panic!("unexpected signal {event}"),
            }
        }
        assert!(loopback);
        for dc in [&control, &video] {
            if dc.ready_state().await.unwrap() != RTCDataChannelState::Open {
                assert!(matches!(dc.poll().await, Some(DataChannelEvent::OnOpen)));
            }
        }
        Self {
            pc: Box::new(pc),
            signaling: ws,
            control,
            video,
            id: 0,
        }
    }

    async fn send(&mut self, message: WireMessage) {
        for chunk in chunk_message(self.id, &message.encode()) {
            self.control.send(chunk.into()).await.unwrap();
        }
        self.id = self.id.wrapping_add(1);
    }

    async fn expect_preempted(mut self) {
        expect_close(&mut self.signaling, CloseCode::Normal).await;
        for dc in [&self.control, &self.video] {
            timeout(Duration::from_secs(3), async {
                while let Some(event) = dc.poll().await {
                    if matches!(
                        event,
                        DataChannelEvent::OnClosing
                            | DataChannelEvent::OnClose
                            | DataChannelEvent::OnError
                    ) {
                        break;
                    }
                }
            })
            .await
            .expect("remote data channel stayed open after takeover");
        }
        self.pc.close().await.unwrap();
    }
}

async fn packet(dc: &dyn DataChannel, chunks: &mut ChunkReassembler) -> WireMessage {
    loop {
        match dc.poll().await {
            Some(DataChannelEvent::OnMessage(message)) => {
                assert!(!message.is_string && message.data.len() <= 16 * 1024);
                if let Some(data) = chunks.push(message.data.freeze()).unwrap() {
                    return WireMessage::decode(data).unwrap();
                }
            }
            None
            | Some(
                DataChannelEvent::OnClose | DataChannelEvent::OnClosing | DataChannelEvent::OnError,
            ) => panic!("data channel closed"),
            _ => {}
        }
    }
}

/// A fixed high-detail desktop exercises fragmentation independently of subsequent deltas.
struct DetailedDesktop(SyntheticSessionBackend);

impl SessionBackend for DetailedDesktop {
    fn create_capture(&self, config: &Config) -> Result<Box<dyn CaptureSource>, CaptureError> {
        let mut source = SyntheticFrameSource::new(1280, 720, config.fps);
        let mut retained = source.next_frame(Duration::ZERO)?.unwrap();
        let mut data = vec![0; 1280 * 720 * 4];
        rand::rngs::StdRng::seed_from_u64(42).fill_bytes(&mut data);
        for pixel in data.as_chunks_mut::<4>().0 {
            pixel[3] = 255;
        }
        retained.buffer = FrameBuffer::BgraBytes {
            stride: 1280 * 4,
            data,
        };
        Ok(Box::new(StaticDesktop {
            source,
            retained,
            ready: true,
            start: std::time::Instant::now(),
        }))
    }
    fn input_injector(&self) -> Arc<dyn InputInjector> {
        self.0.input_injector()
    }
    fn clipboard(&self) -> Arc<dyn ClipboardProvider> {
        self.0.clipboard()
    }
    fn allow_software_encoder_fallback(&self) -> bool {
        true
    }
}

#[tokio::test]
async fn rtc_fragments_large_idr_receives_control_and_yields_to_wss() {
    let host = TestHost::with_settings(
        DetailedDesktop(SyntheticSessionBackend::new(1280, 720)),
        |config| {
            config.rtc_udp_port_min = Some(42000);
            config.rtc_udp_port_max = Some(42100);
            config.profile = ConnectionProfile::WiredLan;
            config.fps = 10;
            config.bitrate_kbps = 40_000;
            config.max_bitrate_kbps = 80_000;
        },
    )
    .await;
    timeout(Duration::from_secs(20), async {
        let mut client = Client::connect(host.addr, &host.cookie, 42000..=42100).await;
        let mut video = ChunkReassembler::default();
        assert!(matches!(
            packet(&*client.video, &mut video).await,
            WireMessage::StreamInfo(_)
        ));
        let WireMessage::VideoFrame(frame) = packet(&*client.video, &mut video).await else {
            panic!("expected video after stream info")
        };
        assert!(
            frame.keyframe && frame.payload.len() > 64 * 1024,
            "IDR size {}",
            frame.payload.len()
        );
        client
            .send(WireMessage::DecodeAck(DecodeAckPacket {
                seq: frame.seq,
                timestamp_us: frame.timestamp_us,
                client_pressure: false,
            }))
            .await;
        let event = InputEvent::Key {
            code: "KeyA".into(),
            pressed: true,
        };
        client.send(WireMessage::InputEvent(event.clone())).await;
        let text = "z".repeat(1024 * 1024);
        client.send(WireMessage::ClipboardText(text.clone())).await;
        client
            .send(WireMessage::HeartbeatPing { timestamp_ms: 42 })
            .await;
        let mut control = ChunkReassembler::default();
        while !matches!(
            packet(&*client.control, &mut control).await,
            WireMessage::HeartbeatPong { timestamp_ms: 42 }
        ) {}
        assert_eq!(host.backend.0.clipboard.read_text(), Some(text));
        assert_eq!(
            host.backend.0.input_sink.snapshot(),
            std::slice::from_ref(&event)
        );
        let (mut replacement, _) = host.control().await;
        client.expect_preempted().await;
        heartbeat(&mut replacement).await;
        expect_input_after_close(
            &host.backend.0.input_sink,
            &[event, InputEvent::ReleaseAllModifiers],
        )
        .await;
    })
    .await
    .expect("RTC streaming and takeover timed out");
}

#[tokio::test]
async fn logout_closes_active_rtc_and_releases_input() {
    let host = TestHost::start().await;
    timeout(Duration::from_secs(15), async {
        let mut client = Client::connect(host.addr, &host.cookie, 1..=u16::MAX).await;
        let event = InputEvent::MouseMove { x: 0.5, y: 0.75 };
        client.send(WireMessage::InputEvent(event.clone())).await;
        client
            .send(WireMessage::HeartbeatPing { timestamp_ms: 7 })
            .await;
        let mut control = ChunkReassembler::default();
        while !matches!(
            packet(&*client.control, &mut control).await,
            WireMessage::HeartbeatPong { timestamp_ms: 7 }
        ) {}
        let mut http = TcpStream::connect(host.addr).await.unwrap();
        let request = format!(
            "POST /api/logout HTTP/1.1\r\nHost: {}\r\nCookie: {}\r\n\
             Content-Length: 0\r\nConnection: close\r\n\r\n",
            host.addr, host.cookie
        );
        http.write_all(request.as_bytes()).await.unwrap();
        let mut response = Vec::new();
        http.read_to_end(&mut response).await.unwrap();
        assert!(response.starts_with(b"HTTP/1.1 200"));
        client.expect_preempted().await;
        expect_input_after_close(
            &host.backend.input_sink,
            &[event, InputEvent::ReleaseAllModifiers],
        )
        .await;
    })
    .await
    .expect("RTC logout timed out");
}

#[tokio::test]
async fn missing_rtc_offer_times_out_and_allows_wss_fallback() {
    let host = TestHost::with_settings(SyntheticSessionBackend::new(640, 360), |cfg| {
        cfg.rtc_timeout_ms = 250
    })
    .await;
    let mut ws = connect_path(host.addr, &host.cookie, "/ws/rtc?viewer=first").await;
    let error = timeout(Duration::from_secs(3), next_signal(&mut ws))
        .await
        .unwrap();
    assert_eq!(error["type"], "error");
    assert!(error["message"].as_str().unwrap().contains("timed out"));
    expect_close(&mut ws, CloseCode::Error).await;
    let mut fallback = connect_path(
        host.addr,
        &host.cookie,
        "/ws/control?viewer=second&previous=first",
    )
    .await;
    assert!(matches!(
        next_packet(&mut fallback).await,
        WireMessage::VideoChannelOffer { .. }
    ));
    heartbeat(&mut fallback).await;
}
