use std::path::PathBuf;

use clap::Parser;
use tracing::info;
use tracing_subscriber::EnvFilter;

use mirror::config::Config;
use mirror::server::build_router;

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

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    load_dotenv();

    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("mirror=info")),
        )
        .init();

    let config = Config::parse();
    config.validate()?;

    info!(
        bind = %config.bind,
        fps = config.fps,
        bitrate_kbps = config.bitrate_kbps,
        max_bitrate_kbps = config.max_bitrate_kbps,
        hidpi = config.hidpi,
        no_tls = config.no_tls,
        data_dir = %config.resolved_data_dir().display(),
        "starting mirror host"
    );

    let app = build_router(config.clone());

    if config.no_tls {
        let listener = tokio::net::TcpListener::bind(config.bind).await?;
        axum::serve(listener, app).await?;
    } else {
        // Phase 1 TODO: load/generate persisted rcgen TLS cert and serve via axum_server::bind_rustls
        return Err(
            "TLS mode not wired yet in scaffold; pass --no-tls --bind 127.0.0.1:8443 for local dev"
                .into(),
        );
    }

    Ok(())
}
