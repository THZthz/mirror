use std::net::SocketAddr;
use std::path::PathBuf;

use axum_server::tls_rustls::RustlsAcceptor;
use clap::Parser;
use rand::RngCore;
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

use mirror::config::Config;
use mirror::server::build_router;
use mirror::server::tls::{
    BoundedLowLatencyTcpAcceptor, HTTP_HEADER_READ_TIMEOUT, MAX_CONCURRENT_CONNECTIONS,
    TLS_HANDSHAKE_TIMEOUT, load_or_generate_rustls_config,
};

fn load_dotenv() {
    // Precedence: process env > local .env (dev) > ~/.config/mirror/.env (LaunchAgent)
    let _ = dotenvy::dotenv();
    if let Ok(home) = std::env::var("HOME") {
        let user_env = PathBuf::from(home)
            .join(".config")
            .join("mirror")
            .join(".env");
        let _ = dotenvy::from_path(user_env);
    }
}

fn generate_ephemeral_dev_password() -> String {
    let mut bytes = [0u8; 12];
    rand::rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    load_dotenv();

    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("mirror=info")),
        )
        .init();

    mirror::host_runtime()?.block_on(serve())
}

async fn serve() -> Result<(), Box<dyn std::error::Error>> {
    let mut config = Config::parse();
    config.validate()?;

    if config.password.trim().is_empty() {
        let generated = generate_ephemeral_dev_password();
        warn!(
            password = %generated,
            "MIRROR_PASSWORD not set on loopback; generated ephemeral dev password for this run"
        );
        config.password = generated;
    }

    let data_dir = config.resolved_data_dir();
    let state_dir = config.resolved_state_dir();
    info!(
        bind = %config.bind,
        protocol = if config.no_tls { "HTTP/WS" } else { "HTTPS/WSS" },
        profile = ?config.profile,
        profile_ceiling_kbps = config.profile.max_video_kbps(),
        writer_budget_kbps = config.profile.writer_budget_kbps(),
        fps = config.fps,
        bitrate_kbps = config.bitrate_kbps,
        max_bitrate_kbps = config.max_bitrate_kbps,
        hidpi = config.hidpi,
        no_tls = config.no_tls,
        webrtc_enabled = config.webrtc_enabled,
        rtc_udp_port_min = ?config.rtc_udp_port_min,
        rtc_udp_port_max = ?config.rtc_udp_port_max,
        rtc_timeout_ms = config.rtc_timeout_ms,
        synthetic = config.synthetic,
        data_dir = %data_dir.display(),
        state_dir = %state_dir.display(),
        "starting mirror host"
    );

    let app = build_router(config.clone());

    let tcp_acceptor = BoundedLowLatencyTcpAcceptor::new(MAX_CONCURRENT_CONNECTIONS);

    if config.no_tls {
        let mut server = axum_server::bind(config.bind)
            .acceptor(tcp_acceptor)
            .first_request_timeout(HTTP_HEADER_READ_TIMEOUT);
        server
            .http_builder()
            .http1()
            .header_read_timeout(HTTP_HEADER_READ_TIMEOUT);
        server
            .serve(app.into_make_service_with_connect_info::<SocketAddr>())
            .await?;
    } else {
        let (tls_config, paths) =
            load_or_generate_rustls_config(&data_dir, &config.tls_sans).await?;
        info!(
            cert = %paths.cert_path.display(),
            regenerated = paths.regenerated,
            "serving HTTPS/WSS with persisted TLS certificate"
        );
        let acceptor = RustlsAcceptor::new(tls_config)
            .handshake_timeout(TLS_HANDSHAKE_TIMEOUT)
            .acceptor(tcp_acceptor);
        let mut server = axum_server::bind(config.bind)
            .acceptor(acceptor)
            .first_request_timeout(HTTP_HEADER_READ_TIMEOUT);
        server
            .http_builder()
            .http1()
            .header_read_timeout(HTTP_HEADER_READ_TIMEOUT);
        server
            .serve(app.into_make_service_with_connect_info::<SocketAddr>())
            .await?;
    }

    Ok(())
}
