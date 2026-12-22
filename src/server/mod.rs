use axum::{
    Json, Router,
    http::{StatusCode, Uri, header},
    response::{IntoResponse, Response},
    routing::get,
};
use rust_embed::Embed;
use serde::Serialize;

use crate::config::Config;

#[derive(Embed)]
#[folder = "web/dist"]
#[allow_missing = true]
struct WebAssets;

#[derive(Debug, Serialize)]
struct HealthResponse {
    status: &'static str,
    version: &'static str,
    fps: u32,
    bitrate_kbps: u32,
    max_bitrate_kbps: u32,
}

pub fn build_router(config: Config) -> Router {
    let health_cfg = config.clone();
    Router::new()
        .route(
            "/api/health",
            get(move || async move {
                Json(HealthResponse {
                    status: "ok",
                    version: env!("CARGO_PKG_VERSION"),
                    fps: health_cfg.fps,
                    bitrate_kbps: health_cfg.bitrate_kbps,
                    max_bitrate_kbps: health_cfg.max_bitrate_kbps,
                })
            }),
        )
        .fallback(serve_embedded_asset)
}

async fn serve_embedded_asset(uri: Uri) -> Response {
    let raw_path = uri.path().trim_start_matches('/');

    // Never serve index.html for unknown API or WebSocket endpoints.
    if raw_path == "api" || raw_path.starts_with("api/") || raw_path == "ws" {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    }

    let path = if raw_path.is_empty() {
        "index.html"
    } else {
        raw_path
    };

    if let Some(file) = WebAssets::get(path) {
        let mime = mime_guess::from_path(path).first_or_octet_stream();
        return ([(header::CONTENT_TYPE, mime.as_ref())], file.data).into_response();
    }

    // SPA fallback to index.html for client-side routes.
    if let Some(index) = WebAssets::get("index.html") {
        return (
            [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
            index.data,
        )
            .into_response();
    }

    (
        StatusCode::NOT_FOUND,
        "Mirror web assets not built yet. Run `npm --prefix web run build`.",
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    fn test_config() -> Config {
        Config {
            bind: "127.0.0.1:8443".parse().unwrap(),
            password: String::new(),
            fps: 60,
            bitrate_kbps: 9_000,
            max_bitrate_kbps: 17_000,
            hidpi: true,
            tls_sans: vec!["localhost".into()],
            data_dir: None,
            no_tls: true,
        }
    }

    #[tokio::test]
    async fn health_endpoint_returns_defaults() {
        let app = build_router(test_config());
        let resp = app
            .oneshot(
                Request::builder()
                    .uri("/api/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(resp.status(), StatusCode::OK);
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        let text = String::from_utf8(body.to_vec()).unwrap();
        assert!(text.contains(r#""bitrate_kbps":9000"#));
        assert!(text.contains(r#""max_bitrate_kbps":17000"#));
    }

    #[tokio::test]
    async fn unknown_api_route_returns_404_not_spa_html() {
        let app = build_router(test_config());
        let resp = app
            .oneshot(
                Request::builder()
                    .uri("/api/does-not-exist")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    }
}
