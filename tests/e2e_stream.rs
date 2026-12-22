use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::http::header;
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::{Message as WsMessage, client::IntoClientRequest};

use mirror::clipboard::ClipboardProvider;
use mirror::config::{Config, QualityPreset, ResolutionScale};
use mirror::encode::{CodecPreference, VideoCodec};
use mirror::input::InputEvent;
use mirror::protocol::{ClientCapabilitiesPacket, DecodeAckPacket, WireMessage};
use mirror::server::tls::LowLatencyTcpAcceptor;
use mirror::server::{SyntheticSessionBackend, build_router_with_backend};

fn test_config(addr: SocketAddr) -> Config {
    Config {
        bind: addr,
        password: "integration-secret-password".into(),
        fps: 30,
        bitrate_kbps: 4_000,
        max_bitrate_kbps: 8_000,
        hidpi: false,
        tls_sans: vec!["localhost".into(), "127.0.0.1".into()],
        data_dir: None,
        no_tls: true,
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

async fn connect_ws(
    addr: SocketAddr,
    cookie: &str,
) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>> {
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
        WireMessage::HeartbeatPing {
            timestamp_ms: 42_424,
        }
        .encode(),
    ))
    .await
    .unwrap();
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
            code: "KeyM".into(),
            pressed: true,
        })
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

    // Client 1 must be closed cleanly by preemption.
    let closed_cleanly = timeout(Duration::from_secs(3), async {
        while let Some(item) = ws1.next().await {
            if matches!(item, Ok(WsMessage::Close(_)) | Err(_)) {
                return true;
            }
        }
        true
    })
    .await
    .unwrap_or(false);
    assert!(closed_cleanly, "client 1 must be closed upon preemption");

    // Client 2 must receive a valid H.264 keyframe.
    let mut ws2_keyframe = false;
    let deadline2 = tokio::time::Instant::now() + Duration::from_secs(5);
    while !ws2_keyframe {
        let remaining = deadline2.saturating_duration_since(tokio::time::Instant::now());
        assert!(!remaining.is_zero(), "timed out waiting for client 2 keyframe");
        if let Some(Ok(WsMessage::Binary(data))) = timeout(remaining, ws2.next()).await.unwrap()
            && let Ok(WireMessage::VideoFrame(pkt)) = WireMessage::decode(data)
            && pkt.keyframe
        {
            ws2_keyframe = true;
        }
    }

    let _ = ws2.close(None).await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    let recorded = input_sink.snapshot();
    assert!(recorded.contains(&InputEvent::MouseMove { x: 0.5, y: 0.25 }));
    assert!(recorded.contains(&InputEvent::Key {
        code: "KeyM".into(),
        pressed: true,
    }));
    assert!(
        recorded.contains(&InputEvent::ReleaseAllModifiers),
        "preemption/disconnect must release held modifiers"
    );

    handle.shutdown();
    let _ = timeout(Duration::from_secs(2), server_task).await;
}

#[tokio::test]
async fn end_to_end_hevc_scaling_multidisplay_clipboard_and_opus_audio() {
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

    // Request HEVC 4:2:0, 50% resolution scaling, secondary display, Opus audio, and clipboard write.
    ws.send(WsMessage::Binary(
        WireMessage::ClientCapabilities(ClientCapabilitiesPacket {
            hevc_420: true,
            hevc_422: false,
            opus_audio: true,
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
        WireMessage::SetAudioEnabled(true).encode(),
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
    let mut saw_opus_audio = false;
    let mut saw_host_clipboard = false;
    let mut host_clipboard_triggered = false;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    while !(saw_hevc_scaled_stream && saw_display_two && saw_opus_audio && saw_host_clipboard) {
        if !host_clipboard_triggered && clipboard.read_text().as_deref() == Some("copied-from-client")
        {
            host_clipboard_triggered = true;
            clipboard.write_text("copied-from-mac-host");
        }

        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out: hevc_scaled={saw_hevc_scaled_stream}, display_two={saw_display_two}, opus={saw_opus_audio}, host_clip={saw_host_clipboard}"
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
                WireMessage::AudioFrame(audio) => {
                    assert_eq!(audio.channels, 2);
                    assert_eq!(audio.sample_rate_khz, 48);
                    assert!(!audio.payload.is_empty());
                    saw_opus_audio = true;
                }
                WireMessage::ClipboardText(text) => {
                    if text == "copied-from-mac-host" {
                        saw_host_clipboard = true;
                    }
                }
                WireMessage::VideoFrame(pkt) => {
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
