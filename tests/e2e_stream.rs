use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::http::header;
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::{
    Message as WsMessage, client::IntoClientRequest, protocol::frame::coding::CloseCode,
};

use mirror::capture::{
    CaptureError, CaptureReconfigure, CaptureSource, CapturedFrame, DisplayGeometry, DisplayInfo,
    SyntheticFrameSource,
};
use mirror::clipboard::{ClipboardProvider, InMemoryClipboard};
use mirror::config::{ColorRange, Config, ConnectionProfile, QualityPreset, ResolutionScale};
use mirror::cursor::{CursorKind, CursorProvider};
use mirror::encode::{CodecPreference, VideoCodec};
use mirror::input::{InputEvent, InputInjector};
use mirror::protocol::{ClientCapabilitiesPacket, CursorMode, DecodeAckPacket, WireMessage};
use mirror::server::tls::LowLatencyTcpAcceptor;
use mirror::server::{SessionBackend, SyntheticSessionBackend, build_router_with_backend};

fn test_config(addr: SocketAddr) -> Config {
    Config {
        bind: addr,
        password: "integration-secret-password".into(),
        totp_secret: None,
        notify_on_login: false,
        profile: ConnectionProfile::Tunnel,
        fps: 30,
        bitrate_kbps: 4_000,
        max_bitrate_kbps: 8_000,
        hidpi: false,
        color_range: ColorRange::Full,
        tls_sans: vec!["localhost".into(), "127.0.0.1".into()],
        data_dir: None,
        state_dir: None,
        no_tls: true,
        trust_proxy: false,
        synthetic: true,
    }
}

async fn login_and_get_cookie(addr: SocketAddr, password: &str) -> String {
    let mut stream = TcpStream::connect(addr).await.expect("connect HTTP");
    let body = format!(r#"{{"password":"{password}"}}"#);
    let req = format!(
        "POST /api/login HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(req.as_bytes()).await.unwrap();

    let mut response = Vec::new();
    stream.read_to_end(&mut response).await.unwrap();
    let text = String::from_utf8(response).unwrap();
    assert!(
        text.starts_with("HTTP/1.1 200 OK"),
        "expected 200 OK login, got: {text}"
    );

    text.lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            if name.eq_ignore_ascii_case("set-cookie") {
                Some(value.trim().split(';').next()?.to_owned())
            } else {
                None
            }
        })
        .expect("Set-Cookie header present")
}

type ClientSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>;

async fn connect_ws(addr: SocketAddr, cookie: &str) -> ClientSocket {
    let url = format!("ws://{addr}/ws");
    let mut req = url.into_client_request().unwrap();
    req.headers_mut()
        .insert(header::ORIGIN, format!("http://{addr}").parse().unwrap());
    req.headers_mut()
        .insert(header::COOKIE, cookie.parse().unwrap());
    let (ws, resp) = tokio_tungstenite::connect_async(req)
        .await
        .expect("WS connect");
    assert_eq!(resp.status().as_u16(), 101);
    ws
}

async fn next_cursor_message(ws: &mut ClientSocket) -> WireMessage {
    loop {
        if let WsMessage::Binary(data) = ws.next().await.unwrap().unwrap() {
            match WireMessage::decode(data).unwrap() {
                cursor @ (WireMessage::CursorShape { .. } | WireMessage::CursorState { .. }) => {
                    return cursor;
                }
                WireMessage::VideoFrame(pkt) => {
                    let ack = WireMessage::DecodeAck(DecodeAckPacket {
                        seq: pkt.seq,
                        timestamp_us: pkt.timestamp_us,
                    });
                    ws.send(WsMessage::Binary(ack.encode())).await.unwrap();
                }
                _ => {}
            }
        }
    }
}

#[tokio::test]
async fn cursor_mode_follows_capture_and_caches_shapes_per_viewer() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let backend = Arc::new(SyntheticSessionBackend::new(320, 180));
    let app = build_router_with_backend(test_config(addr), backend.clone());
    let server = tokio::spawn(axum::serve(listener, app).into_future());
    let cookie = login_and_get_cookie(addr, "integration-secret-password").await;
    let shows_cursor = || backend.synthetic_telemetry().unwrap().shows_cursor;
    let mode = |mode| WsMessage::Binary(WireMessage::SetCursorMode { mode }.encode());
    let custom = CursorKind::CustomPng {
        width: 1,
        height: 1,
        hotspot_x: 0,
        hotspot_y: 0,
        png_bytes: transparent_png().into(),
    };
    backend.cursor.set(true, custom.clone());
    let id = backend.cursor.snapshot().shape_id();
    assert_ne!(id, 0);

    timeout(Duration::from_secs(8), async {
        for _ in 0..2 {
            let mut ws = connect_ws(addr, &cookie).await;
            loop {
                if let WsMessage::Binary(data) = ws.next().await.unwrap().unwrap() {
                    match WireMessage::decode(data).unwrap() {
                        WireMessage::CursorState { .. } | WireMessage::CursorShape { .. } => {
                            panic!("embedded capture must not publish cursor messages")
                        }
                        WireMessage::VideoFrame(_) => break,
                        _ => {}
                    }
                }
            }
            assert!(shows_cursor());
            ws.send(mode(CursorMode::Local)).await.unwrap();
            assert!(matches!(next_cursor_message(&mut ws).await,
                WireMessage::CursorShape { shape_id, .. } if shape_id == id));
            let state = WireMessage::CursorState {
                visible: true,
                css_kind: 0,
                shape_id: id,
            };
            assert_eq!(next_cursor_message(&mut ws).await, state);
            assert!(!shows_cursor());
            backend.cursor.set(false, CursorKind::Text);
            assert_eq!(
                next_cursor_message(&mut ws).await,
                WireMessage::CursorState {
                    visible: false,
                    css_kind: 1,
                    shape_id: 0,
                }
            );
            backend.cursor.set(true, custom.clone());
            assert_eq!(next_cursor_message(&mut ws).await, state);
            ws.send(mode(CursorMode::Embedded)).await.unwrap();
            while !shows_cursor() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            backend.cursor.set(true, CursorKind::Grab);
            assert!(
                timeout(Duration::from_millis(100), next_cursor_message(&mut ws))
                    .await
                    .is_err()
            );
            backend.cursor.set(true, custom.clone());
            ws.send(mode(CursorMode::Local)).await.unwrap();
            assert_eq!(next_cursor_message(&mut ws).await, state);
            assert!(!shows_cursor());
            ws.close(None).await.unwrap();
        }
    })
    .await
    .expect("timed out waiting for cursor synchronization");
    server.abort();
}

/// One fresh desktop frame, then only explicit requests can produce another sample.
struct StaticDesktop {
    source: SyntheticFrameSource,
    retained: CapturedFrame,
    ready: bool,
    start: std::time::Instant,
}

impl CaptureSource for StaticDesktop {
    fn geometry(&self) -> DisplayGeometry {
        self.source.geometry()
    }

    fn list_displays(&self) -> Vec<DisplayInfo> {
        self.source.list_displays()
    }

    fn request_refresh(&mut self) {
        self.ready = true;
    }

    fn pixel_format(&self) -> String {
        self.source.pixel_format()
    }

    fn reconfigure(&mut self, req: CaptureReconfigure) -> Result<DisplayGeometry, CaptureError> {
        self.source.reconfigure(req)
    }

    fn next_frame(&mut self, wait: Duration) -> Result<Option<CapturedFrame>, CaptureError> {
        if !std::mem::take(&mut self.ready) {
            std::thread::sleep(wait);
            return Ok(None);
        }
        self.retained.timestamp_us = self.start.elapsed().as_micros() as u64;
        Ok(Some(self.retained.clone()))
    }
}

struct StaticBackend(SyntheticSessionBackend);

impl SessionBackend for StaticBackend {
    fn create_capture(&self, config: &Config) -> Result<Box<dyn CaptureSource>, CaptureError> {
        let mut source = SyntheticFrameSource::new(320, 180, config.fps);
        let retained = source.next_frame(Duration::ZERO)?.unwrap();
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
async fn idle_desktop_recovers_deferred_keyframes_and_reports_live_settings() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let backend = Arc::new(StaticBackend(SyntheticSessionBackend::new(320, 180)));
    let app = build_router_with_backend(test_config(addr), backend);
    let server = tokio::spawn(axum::serve(listener, app).into_future());
    let cookie = login_and_get_cookie(addr, "integration-secret-password").await;
    let mut ws = connect_ws(addr, &cookie).await;
    timeout(Duration::from_secs(8), async {
        let mut keyframes = Vec::new();
        let mut saw_timing = false;
        let mut target_fps = 30;
        let mut profile = ConnectionProfile::Tunnel;
        loop {
            let WsMessage::Binary(data) = ws.next().await.unwrap().unwrap() else {
                panic!("expected a binary packet on the idle stream");
            };
            let commands = match WireMessage::decode(data).unwrap() {
                WireMessage::PipelineMetrics(metrics) => {
                    assert_eq!(metrics.capture_pixel_format, "synthetic");
                    target_fps = metrics.target_fps;
                    profile = metrics.profile;
                    if profile == ConnectionProfile::Direct {
                        assert_eq!(
                            (metrics.avg_bitrate_kbps, metrics.max_bitrate_kbps),
                            (80_000, 130_000)
                        );
                    }
                    if keyframes.len() == 3 && metrics.encode_us > 0 && metrics.queue_us > 0 {
                        saw_timing = true;
                        vec![WireMessage::SetTargetFps { fps: 0 }]
                    } else {
                        continue;
                    }
                }
                WireMessage::VideoFrame(pkt) => {
                    assert!(pkt.keyframe);
                    keyframes.push(pkt.timestamp_us);
                    ws.send(WsMessage::Binary(
                        WireMessage::DecodeAck(DecodeAckPacket {
                            seq: pkt.seq,
                            timestamp_us: pkt.timestamp_us,
                        })
                        .encode(),
                    ))
                    .await
                    .unwrap();
                    match keyframes.len() {
                        1 => {
                            assert_eq!((profile, target_fps), (ConnectionProfile::Tunnel, 30));
                            vec![WireMessage::SetConnectionProfile {
                                profile: ConnectionProfile::Direct,
                            }]
                        }
                        2 => {
                            assert_eq!(profile, ConnectionProfile::Direct);
                            vec![WireMessage::KeyFrameRequest, WireMessage::KeyFrameRequest]
                        }
                        3 => {
                            assert!(keyframes[2] - keyframes[1] >= 120_000);
                            Vec::new()
                        }
                        4 => {
                            assert!(saw_timing);
                            assert_eq!(target_fps, 15);
                            vec![WireMessage::SetTargetFps { fps: u16::MAX }]
                        }
                        5 => {
                            assert_eq!(target_fps, 240);
                            vec![WireMessage::SetConnectionProfile {
                                profile: ConnectionProfile::Tunnel,
                            }]
                        }
                        _ => {
                            assert_eq!(profile, ConnectionProfile::Tunnel);
                            break;
                        }
                    }
                }
                _ => continue,
            };
            for cmd in commands {
                ws.send(WsMessage::Binary(cmd.encode())).await.unwrap();
            }
        }
    })
    .await
    .expect("idle desktop recovery timed out");
    ws.close(None).await.unwrap();
    server.abort();
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stall {
    InitialRead,
    TextWrite,
    ImageUpload,
    CaptureStartup,
}

struct PausedClipboard {
    inner: InMemoryClipboard,
    at: Stall,
    entered: tokio::sync::Notify,
    resume: std::sync::Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
}

impl PausedClipboard {
    fn pause_once(&self, at: Stall) -> bool {
        if self.at != at {
            return false;
        }
        let receiver = self.resume.lock().unwrap().take();
        let Some(receiver) = receiver else {
            return false;
        };
        self.entered.notify_one();
        let _ = receiver.blocking_recv();
        true
    }
}

impl ClipboardProvider for PausedClipboard {
    fn change_count(&self) -> i64 {
        self.inner.change_count()
    }
    fn read_text(&self) -> Option<String> {
        self.pause_once(Stall::InitialRead);
        self.inner.read_text()
    }
    fn write_text_with_count(&self, text: &str) -> Option<i64> {
        self.pause_once(Stall::TextWrite);
        self.inner.write_text_with_count(text)
    }
    fn write_image_png(&self, png: &[u8]) -> bool {
        self.pause_once(Stall::ImageUpload);
        self.inner.write_image_png(png)
    }
}

struct PausedBackend {
    synthetic: SyntheticSessionBackend,
    clipboard: Arc<PausedClipboard>,
}

impl SessionBackend for PausedBackend {
    fn create_capture(&self, config: &Config) -> Result<Box<dyn CaptureSource>, CaptureError> {
        if self.clipboard.pause_once(Stall::CaptureStartup) {
            return Err(CaptureError::StreamFailed("capture unavailable".into()));
        }
        self.synthetic.create_capture(config)
    }

    fn input_injector(&self) -> Arc<dyn InputInjector> {
        self.synthetic.input_injector()
    }

    fn clipboard(&self) -> Arc<dyn ClipboardProvider> {
        self.clipboard.clone()
    }

    fn allow_software_encoder_fallback(&self) -> bool {
        true
    }
}

async fn assert_takeover_during(stall: Stall) {
    use axum::{
        body::Body,
        http::{Request, StatusCode},
    };
    use tower::ServiceExt;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (resume, wait) = tokio::sync::oneshot::channel();
    let clipboard = Arc::new(PausedClipboard {
        inner: InMemoryClipboard::new(),
        at: stall,
        entered: tokio::sync::Notify::new(),
        resume: std::sync::Mutex::new(Some(wait)),
    });
    let backend = Arc::new(PausedBackend {
        synthetic: SyntheticSessionBackend::new(320, 180),
        clipboard: clipboard.clone(),
    });
    let mut config = test_config(addr);
    config.fps = 1;
    let app = build_router_with_backend(config, backend.clone());
    let server = tokio::spawn(axum::serve(listener, app.clone()).into_future());
    let cookie = login_and_get_cookie(addr, "integration-secret-password").await;
    let mut displaced = connect_ws(addr, &cookie).await;
    if stall != Stall::CaptureStartup {
        loop {
            let message = displaced.next().await.unwrap().unwrap();
            if let WsMessage::Binary(data) = message
                && matches!(WireMessage::decode(data), Ok(WireMessage::VideoFrame(_)))
            {
                break;
            }
        }
    }
    let upload = if stall == Stall::ImageUpload {
        Some(tokio::spawn(
            app.clone().oneshot(
                Request::post("/api/clipboard/image")
                    .header(header::COOKIE, &cookie)
                    .body(Body::from(sample_png_bytes(1)))
                    .unwrap(),
            ),
        ))
    } else {
        if stall == Stall::TextWrite {
            displaced
                .send(WsMessage::Binary(
                    WireMessage::ClipboardText("text".into()).encode(),
                ))
                .await
                .unwrap();
        }
        None
    };
    clipboard.entered.notified().await;

    // Both the registry and image metadata must remain available while the provider waits.
    for (path, expected) in [
        ("/api/input-status", StatusCode::OK),
        ("/api/clipboard/image?id=1", StatusCode::NOT_FOUND),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::get(path)
                    .header(header::COOKIE, &cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), expected);
    }
    let mut replacement = connect_ws(addr, &cookie).await;
    let close = timeout(Duration::from_secs(2), displaced.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let WsMessage::Close(Some(frame)) = close else {
        panic!("displaced viewer received another frame during {stall:?}");
    };
    assert_eq!(frame.code, CloseCode::Normal);
    assert!(frame.reason.contains("took over"));
    loop {
        let message = replacement.next().await.unwrap().unwrap();
        if let WsMessage::Binary(data) = message
            && matches!(WireMessage::decode(data), Ok(WireMessage::VideoFrame(_)))
        {
            break;
        }
    }
    assert!(displaced.next().await.is_none());
    let starts = if stall == Stall::CaptureStartup { 1 } else { 2 };
    assert_eq!(backend.synthetic.input_sink.session_starts(), starts);
    resume.send(()).unwrap();
    if let Some(upload) = upload {
        assert_eq!(
            upload.await.unwrap().unwrap().status(),
            StatusCode::CONFLICT
        );
        let response = app
            .oneshot(
                Request::get("/api/clipboard/image?id=1")
                    .header(header::COOKIE, &cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }
    let _ = replacement.close(None).await;
    server.abort();
}

#[tokio::test]
async fn takeover_stops_frames_while_clipboard_io_is_stalled() {
    for stall in [Stall::InitialRead, Stall::TextWrite, Stall::ImageUpload] {
        timeout(Duration::from_secs(8), assert_takeover_during(stall))
            .await
            .unwrap_or_else(|_| panic!("takeover stalled during {stall:?}"));
    }
}

#[tokio::test]
async fn takeover_closes_normally_during_failing_capture_startup() {
    timeout(
        Duration::from_secs(8),
        assert_takeover_during(Stall::CaptureStartup),
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn end_to_end_synthetic_stream_input_and_session_preemption() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();

    let backend = Arc::new(SyntheticSessionBackend::new(640, 360));
    let input_sink = Arc::clone(&backend.input_sink);
    let app = build_router_with_backend(test_config(addr), backend);

    let handle = axum_server::Handle::new();
    let server_handle = handle.clone();
    let server_task = tokio::spawn(async move {
        axum_server::from_tcp(listener)
            .unwrap()
            .acceptor(LowLatencyTcpAcceptor)
            .handle(server_handle)
            .serve(app.into_make_service_with_connect_info::<SocketAddr>())
            .await
            .unwrap();
    });

    let cookie = login_and_get_cookie(addr, "integration-secret-password").await;

    // Client 1 connects and receives StreamInfo + real H.264 keyframe from VideoToolbox.
    let mut ws1 = connect_ws(addr, &cookie).await;

    let mut saw_stream_info = false;
    let mut saw_keyframe = false;
    let mut saw_pong = false;

    ws1.send(WsMessage::Binary(
        WireMessage::SetQualityPreset(QualityPreset::Low).encode(),
    ))
    .await
    .unwrap();
    ws1.send(WsMessage::Binary(
        WireMessage::InputEvent(InputEvent::MouseMove { x: 0.5, y: 0.25 }).encode(),
    ))
    .await
    .unwrap();
    ws1.send(WsMessage::Binary(
        WireMessage::InputEvent(InputEvent::Key {
            code: "ShiftLeft".into(),
            pressed: true,
        })
        .encode(),
    ))
    .await
    .unwrap();
    // Receiving this pong confirms the host processed the preceding input before takeover.
    ws1.send(WsMessage::Binary(
        WireMessage::HeartbeatPing {
            timestamp_ms: 42_424,
        }
        .encode(),
    ))
    .await
    .unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while !(saw_stream_info && saw_keyframe && saw_pong) {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!remaining.is_zero(), "timed out waiting for stream packets");

        let msg = timeout(remaining, ws1.next())
            .await
            .expect("WS recv timeout")
            .expect("WS stream open")
            .expect("WS frame ok");

        if let WsMessage::Binary(data) = msg {
            match WireMessage::decode(data).expect("valid server wire message") {
                WireMessage::StreamInfo(info) => {
                    assert_eq!(info.width, 640);
                    assert_eq!(info.height, 360);
                    assert!(info.codec_string.starts_with("avc1."));
                    saw_stream_info = true;
                }
                WireMessage::VideoFrame(pkt) => {
                    assert!(pkt.payload.starts_with(&[0x00, 0x00, 0x00, 0x01]));
                    if pkt.keyframe {
                        saw_keyframe = true;
                    }
                    ws1.send(WsMessage::Binary(
                        WireMessage::DecodeAck(DecodeAckPacket {
                            seq: pkt.seq,
                            timestamp_us: pkt.timestamp_us,
                        })
                        .encode(),
                    ))
                    .await
                    .unwrap();
                }
                WireMessage::HeartbeatPong { timestamp_ms } => {
                    assert_eq!(timestamp_ms, 42_424);
                    saw_pong = true;
                }
                _ => {}
            }
        }
    }

    // Client 2 connects and preempts Client 1.
    let mut ws2 = connect_ws(addr, &cookie).await;

    // The displaced viewer needs an explicit normal close to suppress automatic reconnect.
    let close = timeout(Duration::from_secs(3), async {
        loop {
            let message = ws1.next().await.expect("expected a close frame").unwrap();
            if let WsMessage::Close(frame) = message {
                break frame.expect("preemption must include a close status");
            }
        }
    })
    .await
    .expect("timed out waiting for preemption");
    assert_eq!(close.code, CloseCode::Normal);
    assert!(!close.reason.is_empty());

    // Client 2 must receive a valid H.264 keyframe.
    timeout(Duration::from_secs(5), async {
        loop {
            let msg = ws2.next().await.expect("client 2 stream open").unwrap();
            if let WsMessage::Binary(data) = msg
                && let WireMessage::VideoFrame(pkt) = WireMessage::decode(data).unwrap()
                && pkt.keyframe
            {
                break;
            }
        }
    })
    .await
    .expect("timed out waiting for client 2 keyframe");
    assert_eq!(input_sink.session_ends(), 1);
    assert_eq!(
        input_sink.snapshot(),
        [
            InputEvent::MouseMove { x: 0.5, y: 0.25 },
            InputEvent::Key {
                code: "ShiftLeft".into(),
                pressed: true,
            },
            InputEvent::ReleaseAllModifiers,
        ],
        "preemption must release held modifiers before client 2 takes control"
    );

    let _ = ws2.close(None).await;
    let teardown_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while input_sink.session_ends() < 2 && tokio::time::Instant::now() < teardown_deadline {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    assert_eq!(
        input_sink
            .snapshot()
            .iter()
            .filter(|e| **e == InputEvent::ReleaseAllModifiers)
            .count(),
        2,
        "both sessions must release their modifiers"
    );
    assert_eq!(
        input_sink.session_starts(),
        2,
        "each active streaming session must invoke on_session_start"
    );
    assert_eq!(
        input_sink.session_ends(),
        2,
        "preemption and disconnect must each invoke on_session_end"
    );

    handle.shutdown();
    let _ = timeout(Duration::from_secs(2), server_task).await;
}

#[tokio::test]
async fn end_to_end_hevc_scaling_multidisplay_and_clipboard() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();

    let backend = Arc::new(SyntheticSessionBackend::new(640, 360));
    let input_sink = Arc::clone(&backend.input_sink);
    let clipboard = Arc::clone(&backend.clipboard);
    let app = build_router_with_backend(test_config(addr), backend);

    let handle = axum_server::Handle::new();
    let server_handle = handle.clone();
    let server_task = tokio::spawn(async move {
        axum_server::from_tcp(listener)
            .unwrap()
            .acceptor(LowLatencyTcpAcceptor)
            .handle(server_handle)
            .serve(app.into_make_service_with_connect_info::<SocketAddr>())
            .await
            .unwrap();
    });

    let cookie = login_and_get_cookie(addr, "integration-secret-password").await;
    let mut ws = connect_ws(addr, &cookie).await;

    // Request HEVC 4:2:0 at 50% scale on the secondary display and write to the clipboard.
    ws.send(WsMessage::Binary(
        WireMessage::ClientCapabilities(ClientCapabilitiesPacket {
            hevc_420: true,
            hevc_422: false,
            preferred_codec: CodecPreference::Hevc420,
        })
        .encode(),
    ))
    .await
    .unwrap();
    ws.send(WsMessage::Binary(
        WireMessage::SetResolutionScale(ResolutionScale::Scale50).encode(),
    ))
    .await
    .unwrap();
    ws.send(WsMessage::Binary(
        WireMessage::SelectDisplay { display_id: 2 }.encode(),
    ))
    .await
    .unwrap();
    ws.send(WsMessage::Binary(
        WireMessage::ClipboardText("copied-from-client".into()).encode(),
    ))
    .await
    .unwrap();

    let mut saw_hevc_scaled_stream = false;
    let mut saw_display_two = false;
    let mut saw_scaled_frame = false;
    let mut saw_host_clipboard = false;
    let mut host_clipboard_triggered = false;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    while !(saw_scaled_frame && saw_host_clipboard) {
        if !host_clipboard_triggered && clipboard.read_text().as_deref() == Some("copied-from-client")
        {
            host_clipboard_triggered = true;
            clipboard.write_text("copied-from-mac-host");
        }

        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out: hevc_scaled={saw_hevc_scaled_stream}, display_two={saw_display_two}, frame={saw_scaled_frame}, host_clip={saw_host_clipboard}"
        );

        let msg = timeout(remaining, ws.next())
            .await
            .expect("WS recv timeout")
            .expect("WS stream open")
            .expect("WS frame ok");

        if let WsMessage::Binary(data) = msg {
            match WireMessage::decode(data).expect("valid server wire message") {
                WireMessage::StreamInfo(info) => {
                    if info.codec == VideoCodec::Hevc420
                        && info.width == 320
                        && info.height == 180
                        && info.codec_string.starts_with("hvc1.")
                    {
                        saw_hevc_scaled_stream = true;
                    }
                }
                WireMessage::DisplayList(list) => {
                    if list.displays.len() == 2 && list.active_index == 1 {
                        saw_display_two = true;
                    }
                }
                WireMessage::ClipboardText(text) => {
                    if text == "copied-from-mac-host" {
                        saw_host_clipboard = true;
                    }
                }
                WireMessage::VideoFrame(pkt) => {
                    if saw_hevc_scaled_stream && saw_display_two {
                        assert!(!pkt.payload.is_empty());
                        saw_scaled_frame = true;
                    }
                    ws.send(WsMessage::Binary(
                        WireMessage::DecodeAck(DecodeAckPacket {
                            seq: pkt.seq,
                            timestamp_us: pkt.timestamp_us,
                        })
                        .encode(),
                    ))
                    .await
                    .unwrap();
                }
                _ => {}
            }
        }
    }

    assert_eq!(input_sink.selected_display(), 2);

    let _ = ws.close(None).await;
    handle.shutdown();
    let _ = timeout(Duration::from_secs(2), server_task).await;
}

fn transparent_png() -> Vec<u8> {
    vec![
        0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D',
        b'R', 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, b'I', b'D', b'A', b'T', 0x78, 0x9C, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, b'I',
        b'E', b'N', b'D', 0xAE, 0x42, 0x60, 0x82,
    ]
}

fn sample_png_bytes(marker: u8) -> Vec<u8> {
    let mut png = transparent_png();
    png.push(marker);
    png
}

#[tokio::test]
async fn end_to_end_clipboard_image_http_and_ws_notification() {
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();

    let backend = Arc::new(SyntheticSessionBackend::new(320, 180));
    let clipboard = Arc::clone(&backend.clipboard);
    let app = build_router_with_backend(test_config(addr), backend);

    // Unauthenticated requests must be rejected.
    let unauth_get = app
        .clone()
        .oneshot(
            axum::http::Request::builder()
                .method("GET")
                .uri("/api/clipboard/image")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unauth_get.status(), axum::http::StatusCode::UNAUTHORIZED);

    // Login to obtain a valid session cookie.
    let login_resp = app
        .clone()
        .oneshot(
            axum::http::Request::builder()
                .method("POST")
                .uri("/api/login")
                .header("content-type", "application/json")
                .body(axum::body::Body::from(r#"{"password":"integration-secret-password"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(login_resp.status(), axum::http::StatusCode::OK);
    let cookie = login_resp
        .headers()
        .get("set-cookie")
        .unwrap()
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();

    // Non-PNG upload must be rejected with 400.
    let bad_post = app
        .clone()
        .oneshot(
            axum::http::Request::builder()
                .method("POST")
                .uri("/api/clipboard/image")
                .header("cookie", &cookie)
                .header("content-type", "image/png")
                .body(axum::body::Body::from("not a png"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bad_post.status(), axum::http::StatusCode::BAD_REQUEST);

    // Valid PNG upload writes to host clipboard.
    let client_png = sample_png_bytes(1);
    let ok_post = app
        .clone()
        .oneshot(
            axum::http::Request::builder()
                .method("POST")
                .uri("/api/clipboard/image")
                .header("cookie", &cookie)
                .header("content-type", "image/png")
                .body(axum::body::Body::from(client_png.clone()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(ok_post.status(), axum::http::StatusCode::OK);
    assert_eq!(clipboard.read_image_png(), Some(client_png));

    // Start live TCP server so we can verify host image -> WS ClipboardImageReady -> HTTP GET.
    let handle = axum_server::Handle::new();
    let server_handle = handle.clone();
    let server_app = app.clone();
    let server_task = tokio::spawn(async move {
        let _ = axum_server::from_tcp(listener)
            .unwrap()
            .acceptor(LowLatencyTcpAcceptor)
            .handle(server_handle)
            .serve(server_app.into_make_service_with_connect_info::<SocketAddr>())
            .await;
    });

    let mut ws = connect_ws(addr, &cookie).await;

    // Host copies a new PNG image.
    let host_png = sample_png_bytes(2);
    assert!(clipboard.write_image_png(&host_png));

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut ready_id: Option<u64> = None;
    while ready_id.is_none() {
        let remaining = deadline
            .checked_duration_since(tokio::time::Instant::now())
            .expect("timed out waiting for ClipboardImageReady");
        let msg = timeout(remaining, ws.next())
            .await
            .expect("WS recv timeout")
            .expect("WS open")
            .expect("WS ok");
        if let WsMessage::Binary(data) = msg
            && let Ok(WireMessage::ClipboardImageReady { image_id, byte_len }) =
                WireMessage::decode(data)
        {
            assert_eq!(byte_len as usize, host_png.len());
            ready_id = Some(image_id);
        }
    }

    let image_id = ready_id.unwrap();
    let get_resp = app
        .oneshot(
            axum::http::Request::builder()
                .method("GET")
                .uri(format!("/api/clipboard/image?id={image_id}"))
                .header("cookie", &cookie)
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(get_resp.status(), axum::http::StatusCode::OK);
    assert_eq!(
        get_resp.headers().get("content-type").unwrap().to_str().unwrap(),
        "image/png"
    );
    let body = get_resp.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(body.as_ref(), host_png.as_slice());

    // Host switches to text, then copies the same PNG again: WS must re-announce ClipboardImageReady.
    assert!(clipboard.write_text("between images"));
    let text_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut saw_text = false;
    while !saw_text {
        let remaining = text_deadline
            .checked_duration_since(tokio::time::Instant::now())
            .expect("timed out waiting for ClipboardText");
        let msg = timeout(remaining, ws.next())
            .await
            .expect("WS recv timeout")
            .expect("WS open")
            .expect("WS ok");
        if let WsMessage::Binary(data) = msg
            && let Ok(WireMessage::ClipboardText(text)) = WireMessage::decode(data)
            && text == "between images"
        {
            saw_text = true;
        }
    }

    assert!(clipboard.write_image_png(&host_png));
    let reannounce_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut second_ready_id: Option<u64> = None;
    while second_ready_id.is_none() {
        let remaining = reannounce_deadline
            .checked_duration_since(tokio::time::Instant::now())
            .expect("timed out waiting for second ClipboardImageReady");
        let msg = timeout(remaining, ws.next())
            .await
            .expect("WS recv timeout")
            .expect("WS open")
            .expect("WS ok");
        if let WsMessage::Binary(data) = msg
            && let Ok(WireMessage::ClipboardImageReady { image_id: id2, byte_len }) =
                WireMessage::decode(data)
        {
            assert!(id2 > image_id);
            assert_eq!(byte_len as usize, host_png.len());
            second_ready_id = Some(id2);
        }
    }

    let _ = ws.close(None).await;
    handle.shutdown();
    let _ = timeout(Duration::from_secs(2), server_task).await;
}
