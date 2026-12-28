//! Loopback-only browser streaming fixture; never constructs a live session backend.
use std::sync::Arc;

use mirror::config::{ColorRange, Config};
use mirror::server::{SyntheticSessionBackend, build_router_with_backend};

#[tokio::test]
#[ignore = "long-running synthetic host for browser motion checks"]
async fn serve_synthetic_motion() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter("mirror=info")
        .try_init();
    let (Ok(raw_port), Ok(token)) = (
        std::env::var("MIRROR_MOTION_PORT"),
        std::env::var("MIRROR_MOTION_TOKEN"),
    ) else {
        return;
    };
    let port: u16 = raw_port.parse().expect("valid synthetic loopback port");
    assert!(port > 1024 && !token.is_empty());
    let bind = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let config = Config {
        bind,
        password: token,
        totp_secret: None,
        notify_on_login: false,
        webrtc_enabled: true,
        rtc_udp_port_min: None,
        rtc_udp_port_max: None,
        rtc_timeout_ms: 5000,
        profile: mirror::config::ConnectionProfile::Tunnel,
        fps: 30,
        bitrate_kbps: 9_000,
        max_bitrate_kbps: 17_000,
        hidpi: true,
        color_range: ColorRange::Full,
        tls_sans: vec![],
        data_dir: Some("target/motion-browser-data".into()),
        state_dir: None,
        no_tls: true,
        synthetic: true,
        trust_proxy: false,
    };
    config.validate().unwrap();
    let backend = Arc::new(SyntheticSessionBackend::new(3840, 2160));
    let app = build_router_with_backend(config, backend);
    let listener = tokio::net::TcpListener::bind(bind).await.unwrap();
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .await
    .unwrap();
}
