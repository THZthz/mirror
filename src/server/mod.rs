use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket, close_code};
use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{
        ConnectInfo, DefaultBodyLimit, FromRequest, FromRequestParts, Query, Request, State,
        WebSocketUpgrade,
    },
    http::{HeaderMap, HeaderValue, StatusCode, Uri, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rust_embed::Embed;
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use tokio::sync::{Mutex, Semaphore, oneshot, watch};
use tokio::time::{Instant, timeout};
use tracing::{info, warn};

use crate::capture::{
    CaptureError, CaptureObservation, CaptureReconfigure, CaptureSource, CaptureStatus,
    ObservedCapture, SyntheticFrameSource,
};
use crate::clipboard::{
    ClipboardImageStore, ClipboardProvider, ClipboardWriteError, InMemoryClipboard,
    MAX_CLIPBOARD_IMAGE_BYTES, PreparedImage,
};
use crate::config::Config;
use crate::input::{InputInjector, ObservedInputInjector, RecordingInputSink, SessionInput};
use crate::protocol::{COMMON_HEADER_LEN, VIDEO_TOKEN_LEN, WireMessage};
use crate::transport::ws::{SessionSockets, preempted_close_frame, run_wss_session};
use crate::transport::{MAX_CONTROL_BYTES, Session, SessionParams};

pub mod auth;
pub mod login_log;
pub mod notify;
mod signaling;
pub mod tls;

use auth::{AuthManager, LoginOutcome, MAX_CONCURRENT_LOGINS, validate_websocket_origin};
use login_log::{LOGIN_ATTEMPTS_FILENAME, LoginAttemptOutcome, LoginAttemptStore};

#[derive(Embed)]
#[folder = "web/dist"]
#[allow_missing = true]
struct WebAssets;

/// Read-only snapshot of synthetic backend state exposed exclusively for automated E2E tests.
#[derive(Debug, Clone, Serialize)]
pub struct SyntheticTelemetry {
    pub selected_display: u32,
    pub shows_cursor: bool,
    pub input_events: Vec<crate::input::InputEvent>,
    pub clipboard_text: Option<String>,
    pub clipboard_image_bytes: Option<usize>,
}

/// Factory for creating per-session capture sources and input injectors.
///
/// Allows live macOS `ScreenCaptureKit` + `CGEvent` in production and `SyntheticFrameSource`
/// + `RecordingInputSink` in headless/CI integration tests.
pub trait SessionBackend: Send + Sync {
    fn create_capture(&self, config: &Config) -> Result<Box<dyn CaptureSource>, CaptureError>;
    fn create_configured_capture(
        &self,
        config: &Config,
        req: CaptureReconfigure,
    ) -> Result<Box<dyn CaptureSource>, CaptureError> {
        let mut source = self.create_capture(config)?;
        source.reconfigure(req)?;
        Ok(source)
    }
    fn input_injector(&self) -> Arc<dyn InputInjector>;
    fn clipboard(&self) -> Arc<dyn ClipboardProvider>;
    fn allow_software_encoder_fallback(&self) -> bool;
    fn synthetic_telemetry(&self) -> Option<SyntheticTelemetry> {
        None
    }
}

pub struct LiveSessionBackend {
    injector: Arc<dyn InputInjector>,
    clipboard: Arc<dyn ClipboardProvider>,
}

impl Default for LiveSessionBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl LiveSessionBackend {
    pub fn new() -> Self {
        #[cfg(target_os = "macos")]
        let injector: Arc<dyn InputInjector> =
            Arc::new(crate::input::macos::CoreGraphicsInputInjector::new());
        #[cfg(not(target_os = "macos"))]
        let injector: Arc<dyn InputInjector> = Arc::new(RecordingInputSink::default());

        #[cfg(target_os = "macos")]
        let clipboard: Arc<dyn ClipboardProvider> =
            Arc::new(crate::clipboard::MacOsClipboard::new());
        #[cfg(not(target_os = "macos"))]
        let clipboard: Arc<dyn ClipboardProvider> = Arc::new(InMemoryClipboard::new());

        Self {
            injector,
            clipboard,
        }
    }
}

impl SessionBackend for LiveSessionBackend {
    fn create_capture(&self, config: &Config) -> Result<Box<dyn CaptureSource>, CaptureError> {
        #[cfg(target_os = "macos")]
        {
            let source = crate::capture::macos::ScreenCaptureKitSource::start(
                config.fps,
                config.hidpi,
                config.color_range,
            )?;
            Ok(Box::new(source))
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = config;
            Err(CaptureError::UnsupportedPlatform)
        }
    }

    #[cfg(target_os = "macos")]
    fn create_configured_capture(
        &self,
        config: &Config,
        req: CaptureReconfigure,
    ) -> Result<Box<dyn CaptureSource>, CaptureError> {
        Ok(Box::new(
            crate::capture::macos::ScreenCaptureKitSource::start_configured(
                config.hidpi,
                config.color_range,
                req,
            )?,
        ))
    }

    fn input_injector(&self) -> Arc<dyn InputInjector> {
        Arc::clone(&self.injector)
    }

    fn clipboard(&self) -> Arc<dyn ClipboardProvider> {
        Arc::clone(&self.clipboard)
    }

    fn allow_software_encoder_fallback(&self) -> bool {
        false
    }
}

/// Synthetic backend used when `--synthetic` is set or in automated E2E tests (no TCC required).
pub struct SyntheticSessionBackend {
    width: u32,
    height: u32,
    pub input_sink: Arc<RecordingInputSink>,
    pub clipboard: Arc<InMemoryClipboard>,
    shows_cursor: Arc<AtomicBool>,
}

impl SyntheticSessionBackend {
    pub fn new(width: u32, height: u32) -> Self {
        Self {
            width,
            height,
            input_sink: Arc::new(RecordingInputSink::default()),
            clipboard: Arc::new(InMemoryClipboard::new()),
            shows_cursor: Arc::new(AtomicBool::new(true)),
        }
    }
}

impl SessionBackend for SyntheticSessionBackend {
    fn create_capture(&self, config: &Config) -> Result<Box<dyn CaptureSource>, CaptureError> {
        Ok(Box::new(
            SyntheticFrameSource::new(self.width, self.height, config.fps)
                .with_cursor_observation(self.shows_cursor.clone())
                .with_realtime_pacing(true),
        ))
    }

    fn input_injector(&self) -> Arc<dyn InputInjector> {
        Arc::clone(&self.input_sink) as Arc<dyn InputInjector>
    }

    fn clipboard(&self) -> Arc<dyn ClipboardProvider> {
        Arc::clone(&self.clipboard) as Arc<dyn ClipboardProvider>
    }

    fn allow_software_encoder_fallback(&self) -> bool {
        true
    }

    fn synthetic_telemetry(&self) -> Option<SyntheticTelemetry> {
        Some(SyntheticTelemetry {
            selected_display: self.input_sink.selected_display(),
            shows_cursor: self.shows_cursor.load(Ordering::Relaxed),
            input_events: self.input_sink.snapshot(),
            clipboard_text: self.clipboard.read_text(),
            clipboard_image_bytes: self.clipboard.read_image_png().map(|b| b.len()),
        })
    }
}

#[derive(Deserialize)]
struct ViewerQuery {
    viewer: Option<String>,
    previous: Option<String>,
}

struct ActiveSession {
    cookie_id: String,
    input: Arc<SessionInput>,
    viewer: Option<String>,
    video: Option<PendingVideo>,
    done_rx: watch::Receiver<bool>,
    capture_observation: Arc<CaptureObservation>,
}

const VIDEO_OFFER_TTL: Duration = Duration::from_secs(10);
const VIDEO_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);

struct PendingVideo {
    token: [u8; VIDEO_TOKEN_LEN],
    expires: Instant,
    socket: oneshot::Sender<WebSocket>,
}

impl ActiveSession {
    fn claim_video(
        &mut self,
        cookie_id: &str,
        token: &[u8; VIDEO_TOKEN_LEN],
    ) -> Option<oneshot::Sender<WebSocket>> {
        if self.input.is_cancelled() || self.cookie_id != cookie_id {
            return None;
        }
        self.video
            .take_if(|offer| Instant::now() < offer.expires && bool::from(offer.token.ct_eq(token)))
            .map(|offer| offer.socket)
    }
}

pub struct AppState {
    pub config: Config,
    pub auth: AuthManager,
    pub login_log: Arc<LoginAttemptStore>,
    pub backend: Arc<dyn SessionBackend>,
    observed_input: Arc<ObservedInputInjector>,
    clipboard_images: Arc<ClipboardImageStore>,
    login_semaphore: Arc<Semaphore>,
    active_session: Mutex<Option<ActiveSession>>,
    registration: Arc<AtomicU64>,
}

impl AppState {
    pub fn new(config: Config, backend: Arc<dyn SessionBackend>) -> Arc<Self> {
        let totp_secret = config
            .totp_secret
            .as_deref()
            .and_then(crate::config::decode_totp_secret);
        let auth = AuthManager::with_totp(&config.password, !config.no_tls, totp_secret);
        let login_log_path = if config.synthetic && config.state_dir.is_none() {
            None
        } else {
            Some(config.resolved_state_dir().join(LOGIN_ATTEMPTS_FILENAME))
        };
        let login_log = Arc::new(LoginAttemptStore::open(login_log_path));
        let observed_input = Arc::new(ObservedInputInjector::new(backend.input_injector()));
        info!(post_event_access = ?observed_input.post_event_access(), "host input permission preflight");
        Arc::new(Self {
            config,
            auth,
            login_log,
            backend,
            observed_input,
            clipboard_images: Arc::new(ClipboardImageStore::new()),
            login_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_LOGINS)),
            active_session: Mutex::new(None),
            registration: Arc::new(AtomicU64::new(0)),
        })
    }

    /// Revoke the previous owner and publish the new registration atomically.
    /// Uploads can proceed while capture resources are being handed over.
    async fn register_session(
        &self,
        headers: &HeaderMap,
        viewer: Option<String>,
        previous_viewer: Option<&str>,
    ) -> Option<(
        Arc<SessionInput>,
        watch::Sender<bool>,
        Arc<CaptureObservation>,
    )> {
        let mut guard = self.active_session.lock().await;
        // Serialize the post-upgrade authentication check with logout.
        let cookie_id = self.auth.authenticated_session_id(headers)?;
        // Automatic retries may replace their own registration or use a vacant session.
        // Only an explicit connection may displace another viewer.
        if let Some(previous) = previous_viewer
            && guard
                .as_ref()
                .is_some_and(|active| active.viewer.as_deref() != Some(previous))
        {
            return None;
        }

        let previous = guard.take();
        if let Some(prev) = &previous {
            prev.input.revoke();
        }
        let session_id = self.registration.fetch_add(1, Ordering::Release) + 1;
        let (done_tx, done_rx) = watch::channel(false);
        let capture_observation = Arc::new(CaptureObservation::default());
        let input = Arc::new(SessionInput::new(session_id, self.observed_input.clone()));
        *guard = Some(ActiveSession {
            cookie_id,
            input: Arc::clone(&input),
            viewer,
            video: None,
            done_rx,
            capture_observation: capture_observation.clone(),
        });
        drop(guard);

        if let Some(mut prev) = previous {
            let wait_start = std::time::Instant::now();
            info!(
                prev_session_id = prev.input.id,
                "preempting existing active streaming session"
            );
            if self.config.notify_on_login && !self.config.synthetic {
                notify::notify_security_event(
                    "Mirror Session Preempted",
                    "A new remote connection replaced the active desktop session.",
                );
            }
            let wait_result = tokio::time::timeout(
                std::time::Duration::from_secs(3),
                prev.done_rx.wait_for(|done| *done),
            )
            .await;
            let waited_ms = wait_start.elapsed().as_millis() as u64;
            match wait_result {
                Ok(_) => info!(
                    prev_session_id = prev.input.id,
                    waited_ms, "previous streaming session stopped before replacement"
                ),
                Err(_) => warn!(
                    prev_session_id = prev.input.id,
                    waited_ms,
                    "timed out waiting for previous streaming session to stop; proceeding with replacement"
                ),
            }
        }

        info!(session_id, "registered active streaming session");
        if !input.is_cancelled() && self.config.notify_on_login && !self.config.synthetic {
            notify::notify_security_event(
                "Mirror Session Connected",
                &format!("Remote desktop session #{session_id} is now active."),
            );
        }
        Some((input, done_tx, capture_observation))
    }

    async fn offer_video(
        &self,
        session_id: u64,
    ) -> Option<([u8; VIDEO_TOKEN_LEN], oneshot::Receiver<WebSocket>)> {
        let mut active = self.active_session.lock().await;
        let session = active.as_mut().filter(|s| s.input.id == session_id)?;
        let (socket, receiver) = oneshot::channel();
        let token = rand::random();
        session.video = Some(PendingVideo {
            token,
            expires: Instant::now() + VIDEO_OFFER_TTL,
            socket,
        });
        Some((token, receiver))
    }

    async fn clear_session(&self, session_id: u64) {
        let mut guard = self.active_session.lock().await;
        if let Some(session) = guard.as_ref()
            && session.input.id == session_id
        {
            session.input.revoke();
            *guard = None;
        }
    }
}

#[derive(Debug, Serialize)]
struct HealthResponse {
    status: &'static str,
}

#[derive(Debug, Serialize)]
struct SessionStatusResponse {
    authenticated: bool,
    #[serde(rename = "webrtcEnabled")]
    webrtc_enabled: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    totp_required: bool,
}

#[derive(Debug, Deserialize)]
struct LoginRequest {
    password: String,
    #[serde(default)]
    totp_code: Option<String>,
}

#[derive(Debug, Serialize)]
struct ErrorResponse {
    error: String,
}

pub fn build_router(config: Config) -> Router {
    let backend: Arc<dyn SessionBackend> = if config.synthetic {
        Arc::new(SyntheticSessionBackend::new(1280, 720))
    } else {
        Arc::new(LiveSessionBackend::new())
    };
    build_router_with_backend(config, backend)
}

pub fn build_router_with_backend(config: Config, backend: Arc<dyn SessionBackend>) -> Router {
    let state = AppState::new(config, backend);
    Router::new()
        .route("/api/health", get(health_handler))
        .route("/api/session", get(session_status_handler))
        .route("/api/auth/status", get(session_status_handler))
        .route("/api/input-status", get(input_status_handler))
        .route("/api/login-attempts", get(login_attempts_handler))
        .route("/api/login", post(login_handler))
        .route("/api/logout", post(logout_handler))
        .route(
            "/api/clipboard/image",
            get(get_clipboard_image_handler)
                .post(post_clipboard_image_handler)
                .layer(DefaultBodyLimit::max(MAX_CLIPBOARD_IMAGE_BYTES)),
        )
        .route("/api/synthetic/state", get(synthetic_state_handler))
        .route("/ws/rtc", get(ws_handler))
        .route("/ws", get(ws_handler))
        .route("/ws/control", get(ws_handler))
        .route("/ws/video", get(ws_handler))
        .fallback(serve_embedded_asset)
        .with_state(state)
}

async fn health_handler() -> Json<HealthResponse> {
    Json(HealthResponse { status: "ok" })
}

async fn session_status_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Json<SessionStatusResponse> {
    Json(SessionStatusResponse {
        authenticated: state.auth.is_authenticated(&headers),
        totp_required: state.auth.totp_required(),
        webrtc_enabled: state.config.webrtc_enabled,
    })
}

async fn input_status_handler(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if !state.auth.is_authenticated(&headers) {
        return (StatusCode::UNAUTHORIZED, "authentication required").into_response();
    }
    #[derive(Serialize)]
    struct ResponseBody {
        #[serde(flatten)]
        input: crate::input::InputStatus,
        capture: Option<CaptureStatus>,
    }
    let capture = {
        let active = state.active_session.lock().await;
        active
            .as_ref()
            .filter(|session| !*session.done_rx.borrow())
            .map(|session| session.capture_observation.status())
    };
    let mut response = Json(ResponseBody {
        input: state.observed_input.status(),
        capture,
    })
    .into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn login_attempts_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if !state.auth.is_authenticated(&headers) {
        return (StatusCode::UNAUTHORIZED, "authentication required").into_response();
    }
    let mut response = Json(state.login_log.snapshot()).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

#[derive(Debug, Deserialize)]
struct ClipboardImageQuery {
    id: Option<u64>,
}

#[derive(Debug, Serialize)]
struct ClipboardImageUploadResponse {
    image_id: u64,
    byte_len: usize,
}

async fn get_clipboard_image_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<ClipboardImageQuery>,
) -> Response {
    if !state.auth.is_authenticated(&headers) {
        return (StatusCode::UNAUTHORIZED, "authentication required").into_response();
    }

    let cached = if let Some(cached) = state.clipboard_images.get(query.id) {
        Some((cached.id, cached.png))
    } else if query.id.is_none() {
        let clipboard = state.backend.clipboard();
        let images = Arc::clone(&state.clipboard_images);
        tokio::task::spawn_blocking(move || images.read_host_image(clipboard.as_ref()))
            .await
            .ok()
            .flatten()
            .map(|cached| (cached.id, cached.png))
    } else {
        None
    };

    let Some((id, png)) = cached else {
        return (StatusCode::NOT_FOUND, "no clipboard image available").into_response();
    };

    let mut response = (StatusCode::OK, png).into_response();
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("image/png"));
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Ok(val) = HeaderValue::from_str(&id.to_string()) {
        response.headers_mut().insert("x-clipboard-image-id", val);
    }
    response
}

fn upload_error(status: StatusCode) -> Response {
    let error = match status {
        StatusCode::BAD_REQUEST => "invalid or oversized PNG clipboard image",
        StatusCode::CONFLICT => "clipboard upload does not belong to the active viewer",
        _ => "failed to write image to host clipboard",
    };
    (
        status,
        Json(ErrorResponse {
            error: error.into(),
        }),
    )
        .into_response()
}

async fn post_clipboard_image_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ViewerQuery>,
    request: Request,
) -> Response {
    if !state.auth.is_authenticated(request.headers()) {
        return (StatusCode::UNAUTHORIZED, "authentication required").into_response();
    }
    // Bind even a slow request body to the registration that received its headers.
    let registration = Arc::clone(&state.registration);
    let (owner, generation) = {
        let active = state.active_session.lock().await;
        if active.as_ref().and_then(|s| s.viewer.as_ref()) != query.viewer.as_ref() {
            return upload_error(StatusCode::CONFLICT);
        }
        (
            active.as_ref().map(|s| Arc::clone(&s.input)),
            registration.load(Ordering::Acquire),
        )
    };
    let body = match Bytes::from_request(request, &state).await {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };
    let byte_len = body.len();
    let image = match tokio::task::spawn_blocking(move || PreparedImage::new(body)).await {
        Ok(Some(image)) => image,
        Ok(None) => return upload_error(StatusCode::BAD_REQUEST),
        Err(_) => return upload_error(StatusCode::INTERNAL_SERVER_ERROR),
    };
    let current = move || {
        owner.as_ref().is_none_or(|input| !input.is_cancelled())
            && registration.load(Ordering::Acquire) == generation
    };
    let result = state
        .clipboard_images
        .write_client_image(state.backend.clipboard(), image, current)
        .await;
    let image_id = match result {
        Ok(id) => id,
        Err(ClipboardWriteError::Superseded) => return upload_error(StatusCode::CONFLICT),
        Err(ClipboardWriteError::Failed) => return upload_error(StatusCode::INTERNAL_SERVER_ERROR),
    };
    let mut response = (
        StatusCode::OK,
        Json(ClipboardImageUploadResponse { image_id, byte_len }),
    )
        .into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn synthetic_state_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let Some(telemetry) = state.backend.synthetic_telemetry() else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    if !state.auth.is_authenticated(&headers) {
        return (StatusCode::UNAUTHORIZED, "authentication required").into_response();
    }
    Json(telemetry).into_response()
}

fn forwarded_client_ip(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all("x-forwarded-for")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(','))
        .map(str::trim)
        .filter_map(|s| s.parse::<std::net::IpAddr>().ok())
        .next_back()
        .map(|ip| ip.to_string())
}

fn resolve_login_client_key(
    headers: &HeaderMap,
    peer_ip: Option<std::net::IpAddr>,
    trust_proxy: bool,
) -> String {
    match peer_ip {
        Some(ip) if trust_proxy && ip.to_canonical().is_loopback() => {
            forwarded_client_ip(headers).unwrap_or_else(|| ip.to_string())
        }
        Some(ip) => ip.to_string(),
        None if trust_proxy => forwarded_client_ip(headers).unwrap_or_else(|| "local".to_owned()),
        None => "local".to_owned(),
    }
}

fn rate_limited_response(retry_after_secs: u64) -> Response {
    let mut resp = (
        StatusCode::TOO_MANY_REQUESTS,
        Json(ErrorResponse {
            error: format!("too many failed attempts; retry in {retry_after_secs}s"),
        }),
    )
        .into_response();
    if let Ok(val) = HeaderValue::from_str(&retry_after_secs.to_string()) {
        resp.headers_mut().insert(header::RETRY_AFTER, val);
    }
    resp
}

async fn record_login_attempt(
    login_log: Arc<LoginAttemptStore>,
    client_ip: String,
    outcome: LoginAttemptOutcome,
    user_agent: Option<String>,
) {
    let _ = tokio::task::spawn_blocking(move || {
        login_log.record(client_ip, outcome, user_agent.as_deref());
    })
    .await;
}

async fn login_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    connect_info: Option<Extension<ConnectInfo<SocketAddr>>>,
    Json(body): Json<LoginRequest>,
) -> Response {
    let peer_ip = connect_info.map(|Extension(ci)| ci.0.ip());
    let client_key = resolve_login_client_key(&headers, peer_ip, state.config.trust_proxy);
    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    if let Some(retry_after_secs) = state.auth.check_rate_limit(&client_key) {
        record_login_attempt(
            Arc::clone(&state.login_log),
            client_key,
            LoginAttemptOutcome::RateLimited,
            user_agent,
        )
        .await;
        return rate_limited_response(retry_after_secs);
    }

    let Ok(_login_permit) = Arc::clone(&state.login_semaphore).try_acquire_owned() else {
        warn!(
            client = %client_key,
            max_concurrent = MAX_CONCURRENT_LOGINS,
            "login rejected: concurrent verification capacity saturated"
        );
        record_login_attempt(
            Arc::clone(&state.login_log),
            client_key,
            LoginAttemptOutcome::ConcurrencyLimited,
            user_agent,
        )
        .await;
        let mut resp = (
            StatusCode::TOO_MANY_REQUESTS,
            Json(ErrorResponse {
                error: "too many concurrent login attempts; retry shortly".to_owned(),
            }),
        )
            .into_response();
        resp.headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
        return resp;
    };

    let auth_state = Arc::clone(&state);
    let auth_client_key = client_key.clone();
    let password = body.password;
    let totp_code = body.totp_code;
    let outcome = match tokio::task::spawn_blocking(move || {
        let _permit = _login_permit;
        auth_state
            .auth
            .verify_login_with_totp(&auth_client_key, &password, totp_code.as_deref())
    })
    .await
    {
        Ok(outcome) => outcome,
        Err(err) => {
            warn!(error = %err, "blocking login verification task failed");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ErrorResponse {
                    error: "authentication service error".to_owned(),
                }),
            )
                .into_response();
        }
    };

    match outcome {
        LoginOutcome::Authenticated => {
            record_login_attempt(
                Arc::clone(&state.login_log),
                client_key.clone(),
                LoginAttemptOutcome::Succeeded,
                user_agent,
            )
            .await;
            if state.config.notify_on_login && !state.config.synthetic {
                notify::notify_security_event(
                    "Mirror Login",
                    &format!("New authenticated login from {client_key}."),
                );
            }
            let cookie = state.auth.issue_session_cookie();
            let mut resp = (
                StatusCode::OK,
                Json(SessionStatusResponse {
                    authenticated: true,
                    totp_required: state.auth.totp_required(),
                    webrtc_enabled: state.config.webrtc_enabled,
                }),
            )
                .into_response();
            if let Ok(val) = HeaderValue::from_str(&cookie) {
                resp.headers_mut().insert(header::SET_COOKIE, val);
            }
            resp
        }
        LoginOutcome::InvalidPassword => {
            record_login_attempt(
                Arc::clone(&state.login_log),
                client_key,
                LoginAttemptOutcome::InvalidCredentials,
                user_agent,
            )
            .await;
            (
                StatusCode::UNAUTHORIZED,
                Json(ErrorResponse {
                    error: "invalid credentials".to_owned(),
                }),
            )
                .into_response()
        }
        LoginOutcome::RateLimited { retry_after_secs } => {
            record_login_attempt(
                Arc::clone(&state.login_log),
                client_key,
                LoginAttemptOutcome::RateLimited,
                user_agent,
            )
            .await;
            rate_limited_response(retry_after_secs)
        }
    }
}

async fn logout_handler(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let active = state.active_session.lock().await;
    if let Some(session) = active.as_ref()
        && state.auth.authenticated_session_id(&headers).as_ref() == Some(&session.cookie_id)
    {
        session.input.revoke();
    }
    state.auth.revoke_from_headers(&headers);
    drop(active);
    let mut resp = (
        StatusCode::OK,
        Json(SessionStatusResponse {
            authenticated: false,
            totp_required: state.auth.totp_required(),
            webrtc_enabled: state.config.webrtc_enabled,
        }),
    )
        .into_response();
    if let Ok(val) = HeaderValue::from_str(&state.auth.clear_session_cookie()) {
        resp.headers_mut().insert(header::SET_COOKIE, val);
    }
    resp
}

/// Formats a concise RFC 6455 close reason (at most 123 UTF-8 bytes) for capture startup errors.
fn format_capture_close_reason(err: &CaptureError) -> String {
    let raw = match err {
        CaptureError::PermissionDenied(msg) => {
            format!("Screen Recording permission denied: {msg}. Grant access in System Settings.")
        }
        other => format!("Capture failed: {other}"),
    };
    crate::protocol::truncate_utf8_at_char_boundary(&raw, 123).to_owned()
}

async fn ws_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ViewerQuery>,
    req: Request,
) -> Response {
    let (mut parts, _body) = req.into_parts();

    let rtc = parts.uri.path() == "/ws/rtc";
    if rtc && !state.config.webrtc_enabled {
        return StatusCode::NOT_FOUND.into_response();
    }
    if !validate_websocket_origin(&parts.headers) {
        warn!("rejected WebSocket upgrade due to missing or mismatched Origin header");
        return (StatusCode::FORBIDDEN, "invalid WebSocket Origin").into_response();
    }

    let Some(cookie_id) = state.auth.authenticated_session_id(&parts.headers) else {
        return (StatusCode::UNAUTHORIZED, "authentication required").into_response();
    };

    let ws = match WebSocketUpgrade::from_request_parts(&mut parts, &state).await {
        Ok(ws) => ws
            .max_message_size(MAX_CONTROL_BYTES)
            .max_frame_size(MAX_CONTROL_BYTES),
        Err(rejection) => return rejection.into_response(),
    };

    if parts.uri.path() == "/ws/video" {
        return ws.on_upgrade(move |socket| attach_video(state, socket, cookie_id));
    }
    let dual = parts.uri.path() == "/ws/control";
    let headers = parts.headers;
    ws.on_upgrade(move |mut socket| async move {
        let Some((input, done_tx, capture_observation)) = state
            .register_session(&headers, query.viewer, query.previous.as_deref())
            .await
        else {
            let _ = socket
                .send(Message::Close(Some(preempted_close_frame())))
                .await;
            return;
        };
        let session_id = input.id;
        let capture_state = Arc::clone(&state);
        let params = SessionParams {
            profile: state.config.profile,
            fps: state.config.fps,
            bitrate_kbps: state.config.bitrate_kbps,
            max_bitrate_kbps: state.config.max_bitrate_kbps,
            allow_software_fallback: state.backend.allow_software_encoder_fallback(),
        };
        let session = Session {
            input,
            create_capture: Box::new(move |req| {
                let capture = capture_state
                    .backend
                    .create_configured_capture(&capture_state.config, req)
                    .map_err(|err| format_capture_close_reason(&err))?;
                Ok(Box::new(ObservedCapture::new(capture, capture_observation)))
            }),
            clipboard: state.backend.clipboard(),
            clipboard_images: Arc::clone(&state.clipboard_images),
            params,
        };
        if rtc {
            signaling::run(socket, &state.config, session).await;
        } else {
            let mut video = None;
            if dual && let Some((token, receiver)) = state.offer_video(session_id).await {
                let offer = WireMessage::VideoChannelOffer { token };
                if socket.send(Message::Binary(offer.encode())).await.is_err() {
                    state.clear_session(session_id).await;
                    return;
                }
                video = Some(receiver);
            }
            run_wss_session(
                SessionSockets {
                    control: socket,
                    video,
                },
                session,
            )
            .await;
        }
        info!(session_id, "streaming session disconnected");
        let _ = done_tx.send(true);
        state.clear_session(session_id).await;
    })
}

async fn attach_video(state: Arc<AppState>, mut socket: WebSocket, cookie_id: String) {
    if let Ok(Some(Ok(Message::Binary(data)))) =
        timeout(VIDEO_HANDSHAKE_TIMEOUT, socket.recv()).await
        && data.len() == COMMON_HEADER_LEN + VIDEO_TOKEN_LEN
        && let Ok(WireMessage::AttachVideoChannel { token }) = WireMessage::decode(data)
    {
        // Consume the offer atomically. Its receiver belongs only to this control session.
        let sender = state
            .active_session
            .lock()
            .await
            .as_mut()
            .and_then(|session| session.claim_video(&cookie_id, &token));
        if let Some(sender) = sender {
            // Confirm attachment independently of capture discovery and encoder startup.
            let attached = Message::Binary(WireMessage::VideoChannelAttached.encode());
            if !matches!(
                timeout(VIDEO_HANDSHAKE_TIMEOUT, socket.send(attached)).await,
                Ok(Ok(()))
            ) {
                return;
            }
            match sender.send(socket) {
                Ok(()) => return,
                Err(returned) => socket = returned,
            }
        }
    }
    let _ = socket
        .send(Message::Close(Some(CloseFrame {
            code: close_code::POLICY,
            reason: "Video offer revoked or invalid".into(),
        })))
        .await;
}

async fn serve_embedded_asset(uri: Uri) -> Response {
    let raw_path = uri.path().trim_start_matches('/');

    // Never serve index.html for unknown API or WebSocket endpoints.
    if raw_path == "api"
        || raw_path.starts_with("api/")
        || raw_path == "ws"
        || raw_path.starts_with("ws/")
    {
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

    fn authenticated_headers(state: &AppState) -> HeaderMap {
        let cookie = state.auth.issue_session_cookie();
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            cookie.split(';').next().unwrap().parse().unwrap(),
        );
        headers
    }

    #[tokio::test]
    async fn logout_only_revokes_the_owning_cookie_and_prevents_late_registration() {
        let state = AppState::new(
            test_config(),
            Arc::new(SyntheticSessionBackend::new(640, 360)),
        );
        let owner = authenticated_headers(&state);
        let other = authenticated_headers(&state);
        let (input, _done, _) = state.register_session(&owner, None, None).await.unwrap();
        assert!(input.start(1));
        let _ = logout_handler(State(state.clone()), other).await;
        assert!(!input.is_cancelled());
        let _ = logout_handler(State(state.clone()), owner.clone()).await;
        assert!(input.is_cancelled());
        assert!(state.register_session(&owner, None, None).await.is_none());
    }

    #[tokio::test]
    async fn disabled_rtc_is_reported_and_rejects_upgrades() {
        let app = build_router(Config {
            webrtc_enabled: false,
            ..test_config()
        });
        let resp = app
            .clone()
            .oneshot(Request::get("/ws/rtc").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        for path in ["/api/session", "/api/auth/status"] {
            let resp = app
                .clone()
                .oneshot(Request::get(path).body(Body::empty()).unwrap())
                .await
                .unwrap();
            let bytes = resp.into_body().collect().await.unwrap().to_bytes();
            let status: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(status["webrtcEnabled"], false);
        }
    }

    fn test_config() -> Config {
        Config {
            bind: "127.0.0.1:8443".parse().unwrap(),
            password: "test-password".into(),
            totp_secret: None,
            notify_on_login: false,
            webrtc_enabled: true,
            rtc_udp_port_min: None,
            rtc_udp_port_max: None,
            rtc_timeout_ms: 5000,
            profile: crate::config::ConnectionProfile::Tunnel,
            fps: 60,
            bitrate_kbps: 9_000,
            max_bitrate_kbps: 17_000,
            hidpi: true,
            color_range: crate::config::ColorRange::Full,
            tls_sans: vec!["localhost".into()],
            data_dir: None,
            state_dir: None,
            no_tls: true,
            trust_proxy: false,
            synthetic: true,
        }
    }

    #[tokio::test]
    async fn health_endpoint_returns_minimal_status() {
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
        assert_eq!(text, r#"{"status":"ok"}"#);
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

    #[tokio::test]
    async fn login_cookie_authenticates_session_and_logout_revokes_it() {
        let app = build_router(test_config());

        // Wrong password returns 401.
        let bad = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/login")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"password":"wrong"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad.status(), StatusCode::UNAUTHORIZED);

        // Correct password returns 200 + Set-Cookie.
        let ok = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/login")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"password":"test-password"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
        let cookie_header = ok
            .headers()
            .get(header::SET_COOKIE)
            .expect("session cookie")
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_owned();

        let unauthenticated = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/input-status")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauthenticated.status(), StatusCode::UNAUTHORIZED);
        let diagnostics = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/input-status")
                    .header(header::COOKIE, &cookie_header)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(diagnostics.status(), StatusCode::OK);
        assert_eq!(
            diagnostics.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-store"
        );
        let diag = diagnostics.into_body().collect().await.unwrap().to_bytes();
        let diag: serde_json::Value = serde_json::from_slice(&diag).unwrap();
        assert_eq!(diag["post_event_access"], true);
        assert_eq!(diag["attempted"], 0);
        assert!(diag["capture"].is_null());

        // /api/session reports authenticated: true with cookie.
        let sess = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/session")
                    .header(header::COOKIE, &cookie_header)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let sess_body = sess.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(
            String::from_utf8(sess_body.to_vec()).unwrap(),
            r#"{"authenticated":true,"webrtcEnabled":true}"#
        );

        // Logout revokes the cookie.
        let logout = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/logout")
                    .header(header::COOKIE, &cookie_header)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(logout.status(), StatusCode::OK);

        let after_logout = app
            .oneshot(
                Request::builder()
                    .uri("/api/session")
                    .header(header::COOKIE, &cookie_header)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let after_body = after_logout.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(
            String::from_utf8(after_body.to_vec()).unwrap(),
            r#"{"authenticated":false,"webrtcEnabled":true}"#
        );
    }

    #[tokio::test]
    async fn ws_rejects_bad_origin_and_unauthenticated_requests() {
        let app = build_router(test_config());

        for path in ["/ws", "/ws/control", "/ws/video", "/ws/rtc"] {
            for (origin, status) in [
                (None, StatusCode::FORBIDDEN),
                (Some("https://attacker.example"), StatusCode::FORBIDDEN),
                (Some("http://127.0.0.1:8443"), StatusCode::UNAUTHORIZED),
            ] {
                let mut request = Request::builder()
                    .uri(path)
                    .header(header::HOST, "127.0.0.1:8443")
                    .header(header::CONNECTION, "upgrade")
                    .header(header::UPGRADE, "websocket")
                    .header(header::SEC_WEBSOCKET_VERSION, "13")
                    .header(header::SEC_WEBSOCKET_KEY, "dGhlIHNhbXBsZSBub25jZQ==");
                if let Some(origin) = origin {
                    request = request.header(header::ORIGIN, origin);
                }
                let response = app
                    .clone()
                    .oneshot(request.body(Body::empty()).unwrap())
                    .await
                    .unwrap();
                assert_eq!(response.status(), status, "{path} with origin {origin:?}");
            }
        }
    }

    #[tokio::test]
    async fn synthetic_state_requires_synthetic_backend_and_auth() {
        let mut live_cfg = test_config();
        live_cfg.synthetic = false;
        let live_app = build_router(live_cfg);
        let live_resp = live_app
            .oneshot(
                Request::builder()
                    .uri("/api/synthetic/state")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(live_resp.status(), StatusCode::NOT_FOUND);

        let backend = Arc::new(SyntheticSessionBackend::new(640, 360));
        backend
            .input_sink
            .inject(crate::input::InputEvent::Key {
                code: "KeyA".into(),
                pressed: true,
            })
            .unwrap();
        let synth_app = build_router_with_backend(test_config(), backend);

        let unauth = synth_app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/synthetic/state")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        let login = synth_app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/login")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"password":"test-password"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        let cookie = login
            .headers()
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_owned();

        let authed = synth_app
            .oneshot(
                Request::builder()
                    .uri("/api/synthetic/state")
                    .header(header::COOKIE, cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(authed.status(), StatusCode::OK);
        let body = authed.into_body().collect().await.unwrap().to_bytes();
        let text = String::from_utf8(body.to_vec()).unwrap();
        assert!(text.contains(r#""code":"KeyA""#));
    }

    #[tokio::test]
    async fn clipboard_uploads_follow_registered_viewer_even_during_startup() {
        let backend = Arc::new(SyntheticSessionBackend::new(640, 360));
        let state = AppState::new(test_config(), backend);
        let cookie = state.auth.issue_session_cookie();
        let cookie = cookie.split(';').next().unwrap();
        let app = Router::new()
            .route("/api/clipboard/image", post(post_clipboard_image_handler))
            .with_state(state.clone());
        let upload = async |query: &str| {
            app.clone()
                .oneshot(
                    Request::post(format!("/api/clipboard/image{query}"))
                        .header(header::COOKIE, cookie)
                        .body(Body::from(&b"\x89PNG\r\n\x1a\nimage"[..]))
                        .unwrap(),
                )
                .await
                .unwrap()
                .status()
        };
        assert_eq!(upload("").await, StatusCode::OK);
        assert_eq!(upload("?viewer=missing").await, StatusCode::CONFLICT);
        let (legacy, _done, _) = state
            .register_session(&authenticated_headers(&state), None, None)
            .await
            .unwrap();
        assert_eq!(upload("").await, StatusCode::OK);
        assert!(legacy.start(1));
        assert_eq!(upload("").await, StatusCode::OK);
        assert_eq!(upload("?viewer=missing").await, StatusCode::CONFLICT);
        state.clear_session(legacy.id).await;

        let (viewer, _done, _) = state
            .register_session(&authenticated_headers(&state), Some("current".into()), None)
            .await
            .unwrap();
        assert_eq!(upload("").await, StatusCode::CONFLICT);
        assert_eq!(upload("?viewer=other").await, StatusCode::CONFLICT);
        assert_eq!(upload("?viewer=current").await, StatusCode::OK);
        assert!(viewer.with_active(|_| ()).is_none());
        assert!(viewer.start(1));
        assert_eq!(upload("").await, StatusCode::CONFLICT);
        assert_eq!(upload("?viewer=current").await, StatusCode::OK);
        assert_eq!(state.clipboard_images.lock().write_epoch, 5);
    }

    #[tokio::test]
    async fn slow_upload_body_cannot_cross_registrations_with_the_same_viewer_id() {
        let backend = Arc::new(SyntheticSessionBackend::new(640, 360));
        let state = AppState::new(test_config(), backend.clone());
        let app = Router::new()
            .route("/api/clipboard/image", post(post_clipboard_image_handler))
            .with_state(state.clone());
        let (_, done, _) = state
            .register_session(&authenticated_headers(&state), Some("tab".into()), None)
            .await
            .unwrap();
        let (started, reading) = tokio::sync::oneshot::channel();
        let (resume, wait) = tokio::sync::oneshot::channel();
        let body = Body::from_stream(futures_util::stream::once(async move {
            started.send(()).unwrap();
            wait.await.unwrap();
            Ok::<_, std::io::Error>(Bytes::from_static(b"\x89PNG\r\n\x1a\nslow"))
        }));
        let upload = tokio::spawn(
            app.oneshot(
                Request::post("/api/clipboard/image?viewer=tab")
                    .header(
                        header::COOKIE,
                        state.auth.issue_session_cookie().split(';').next().unwrap(),
                    )
                    .body(body)
                    .unwrap(),
            ),
        );
        reading.await.unwrap();
        done.send(true).unwrap();
        let (_current, _done, _) = state
            .register_session(&authenticated_headers(&state), Some("tab".into()), None)
            .await
            .unwrap();
        resume.send(()).unwrap();
        assert_eq!(
            upload.await.unwrap().unwrap().status(),
            StatusCode::CONFLICT
        );
        assert_eq!(backend.clipboard.change_count(), 0);
        assert!(state.clipboard_images.get(None).is_none());
    }

    #[tokio::test]
    async fn timed_out_viewer_cannot_release_input_or_upload_to_the_replacement_session() {
        use crate::input::InputEvent;

        let backend = Arc::new(SyntheticSessionBackend::new(640, 360));
        let state = AppState::new(test_config(), backend.clone());
        let cookie = state.auth.issue_session_cookie();
        let cookie = cookie.split(';').next().unwrap();
        let app = Router::new()
            .route("/api/clipboard/image", post(post_clipboard_image_handler))
            .with_state(state.clone());
        let upload = |viewer: &str, png: &'static [u8]| {
            app.clone().oneshot(
                Request::post(format!("/api/clipboard/image?viewer={viewer}"))
                    .header(header::COOKIE, cookie)
                    .body(Body::from(png))
                    .unwrap(),
            )
        };
        let (first, _stalled, _) = state
            .register_session(&authenticated_headers(&state), Some("first".into()), None)
            .await
            .unwrap();
        assert!(first.start(1));
        let press = |session: &SessionInput, code: &str| {
            session
                .with_active(|injector| {
                    injector
                        .inject(InputEvent::Key {
                            code: code.into(),
                            pressed: true,
                        })
                        .unwrap();
                })
                .unwrap();
        };
        press(&first, "ShiftLeft");
        let (second, _done, _) = state
            .register_session(&authenticated_headers(&state), Some("second".into()), None)
            .await
            .unwrap();
        assert!(first.is_cancelled());
        assert!(second.id > first.id);
        assert!(second.start(2));
        press(&second, "KeyA");
        assert!(!first.start(1));
        first.revoke();
        assert!(
            first
                .with_active(|input| input.inject(InputEvent::ReleaseAllModifiers))
                .is_none()
        );
        assert_eq!(
            backend.input_sink.snapshot(),
            [
                InputEvent::Key {
                    code: "ShiftLeft".into(),
                    pressed: true
                },
                InputEvent::ReleaseAllModifiers,
                InputEvent::Key {
                    code: "KeyA".into(),
                    pressed: true
                },
            ]
        );

        let active_png = b"\x89PNG\r\n\x1a\nactive";
        assert_eq!(
            upload("second", active_png).await.unwrap().status(),
            StatusCode::OK
        );
        assert_eq!(
            upload("first", b"\x89PNG\r\n\x1a\nstale")
                .await
                .unwrap()
                .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(backend.clipboard.read_image_png().unwrap(), active_png);
        assert_eq!(state.clipboard_images.lock().write_epoch, 1);
        assert_eq!(
            state.clipboard_images.get(None).unwrap().png.as_ref(),
            active_png
        );
        state.clear_session(second.id).await;
    }

    #[tokio::test]
    async fn register_session_serializes_concurrent_preemption() {
        let backend = Arc::new(SyntheticSessionBackend::new(640, 360));
        let state = AppState::new(test_config(), backend);

        let (input1, done1, _) = state
            .register_session(&authenticated_headers(&state), None, None)
            .await
            .unwrap();
        assert_eq!(input1.id, 1);

        let mut connectors = tokio::task::JoinSet::new();
        for _ in 0..2 {
            let state = Arc::clone(&state);
            connectors.spawn(async move {
                state
                    .register_session(&authenticated_headers(&state), None, None)
                    .await
                    .unwrap()
            });
        }

        // First session receives cancel before either waiter can replace it.
        input1.cancelled().await;
        assert!(input1.is_cancelled());
        let _ = done1.send(true);

        let (input2, done2, _) = connectors.join_next().await.unwrap().unwrap();
        input2.cancelled().await;
        let _ = done2.send(true);
        let (input3, done3, _) = connectors.join_next().await.unwrap().unwrap();
        assert!(input2.id > input1.id);
        assert!(input3.id > input2.id);
        assert!(!input3.is_cancelled());
        let _ = done3.send(true);
    }

    #[test]
    fn format_capture_close_reason_stays_within_rfc6455_limit() {
        let long_msg = "denied ".repeat(40);
        let reason = format_capture_close_reason(&CaptureError::PermissionDenied(long_msg));
        assert!(reason.len() <= 123);
        assert!(reason.starts_with("Screen Recording permission denied:"));

        let other = format_capture_close_reason(&CaptureError::UnsupportedPlatform);
        assert!(other.len() <= 123);
        assert!(other.contains("Capture failed:"));
    }

    #[test]
    fn resolve_login_client_key_trusts_forwarded_ip_only_from_loopback_proxy() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static("198.51.100.99, 203.0.113.10"),
        );

        let loopback: std::net::IpAddr = "127.0.0.1".parse().unwrap();
        let v4_mapped_loopback: std::net::IpAddr = "::ffff:127.0.0.1".parse().unwrap();
        let remote: std::net::IpAddr = "198.51.100.5".parse().unwrap();

        assert_eq!(
            resolve_login_client_key(&headers, Some(loopback), true),
            "203.0.113.10"
        );
        assert_eq!(
            resolve_login_client_key(&headers, Some(v4_mapped_loopback), true),
            "203.0.113.10"
        );
        assert_eq!(
            resolve_login_client_key(&headers, Some(loopback), false),
            "127.0.0.1"
        );
        assert_eq!(
            resolve_login_client_key(&headers, Some(remote), true),
            "198.51.100.5"
        );

        let mut multi_headers = HeaderMap::new();
        multi_headers.append(
            "x-forwarded-for",
            HeaderValue::from_static("198.51.100.77, 203.0.113.10"),
        );
        multi_headers.append(
            "x-forwarded-for",
            HeaderValue::from_static("203.0.113.42, not-an-ip"),
        );
        assert_eq!(
            resolve_login_client_key(&multi_headers, Some(loopback), true),
            "203.0.113.42"
        );

        let mut bad_headers = HeaderMap::new();
        bad_headers.insert("x-forwarded-for", HeaderValue::from_static("not-an-ip"));
        assert_eq!(
            resolve_login_client_key(&bad_headers, Some(loopback), true),
            "127.0.0.1"
        );
        assert_eq!(resolve_login_client_key(&headers, None, false), "local");
        assert_eq!(
            resolve_login_client_key(&headers, None, true),
            "203.0.113.10"
        );
    }

    #[tokio::test]
    async fn clear_session_only_removes_matching_session_id() {
        let state = AppState::new(
            test_config(),
            Arc::new(SyntheticSessionBackend::new(640, 360)),
        );
        let (first, first_done, _) = state
            .register_session(&authenticated_headers(&state), None, None)
            .await
            .unwrap();
        let _ = first_done.send(true);
        state.clear_session(first.id).await;
        assert!(state.active_session.lock().await.is_none());

        let (second, _second_done, _) = state
            .register_session(&authenticated_headers(&state), None, None)
            .await
            .unwrap();
        // Clearing an older id must not disturb the newer active session.
        state.clear_session(first.id).await;
        assert_eq!(
            state
                .active_session
                .lock()
                .await
                .as_ref()
                .map(|s| s.input.id),
            Some(second.id)
        );
        state.clear_session(second.id).await;
        assert!(state.active_session.lock().await.is_none());
    }

    #[tokio::test]
    async fn login_handler_rejects_when_concurrency_semaphore_is_saturated() {
        let state = AppState::new(test_config(), Arc::new(SyntheticSessionBackend::new(640, 360)));
        let _held = state
            .login_semaphore
            .acquire_many(MAX_CONCURRENT_LOGINS as u32)
            .await
            .unwrap();
        let app = Router::new()
            .route("/api/login", post(login_handler))
            .with_state(Arc::clone(&state));

        let resp = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/login")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"password":"test-password"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(resp.headers().get(header::RETRY_AFTER).unwrap(), "1");
    }

    #[tokio::test]
    async fn rate_limited_client_fails_fast_before_acquiring_login_semaphore() {
        let state = AppState::new(test_config(), Arc::new(SyntheticSessionBackend::new(640, 360)));
        for _ in 0..5 {
            assert_eq!(
                state.auth.verify_login("local", "wrong-password"),
                LoginOutcome::InvalidPassword
            );
        }
        // Saturate global login semaphore; the already-locked client should still hit
        // the fast-path lockout response (Retry-After ~60s) rather than the semaphore's 1s cap.
        let _held = state
            .login_semaphore
            .acquire_many(MAX_CONCURRENT_LOGINS as u32)
            .await
            .unwrap();
        let app = Router::new()
            .route("/api/login", post(login_handler))
            .with_state(Arc::clone(&state));

        let resp = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/login")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"password":"test-password"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
        let retry_after: u64 = resp
            .headers()
            .get(header::RETRY_AFTER)
            .unwrap()
            .to_str()
            .unwrap()
            .parse()
            .unwrap();
        assert!(retry_after >= 50, "expected lockout Retry-After, got {retry_after}");
    }

    #[tokio::test]
    async fn session_reports_totp_required_and_login_rejects_missing_code() {
        let mut cfg = test_config();
        cfg.totp_secret = Some("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ".into());
        let app = build_router(cfg);

        let sess = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/session")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let sess_body = sess.into_body().collect().await.unwrap().to_bytes();
        let sess_json: serde_json::Value = serde_json::from_slice(&sess_body).unwrap();
        assert_eq!(sess_json["authenticated"], false);
        assert_eq!(sess_json["totp_required"], true);

        let missing_code = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/login")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"password":"test-password"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(missing_code.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn login_attempts_endpoint_requires_auth_and_records_outcomes() {
        let app = build_router(test_config());

        let unauth = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/login-attempts")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        let failed = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/login")
                    .header(header::CONTENT_TYPE, "application/json")
                    .header(header::USER_AGENT, "BadBot/1.0")
                    .body(Body::from(r#"{"password":"wrong"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(failed.status(), StatusCode::UNAUTHORIZED);

        let ok_login = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/login")
                    .header(header::CONTENT_TYPE, "application/json")
                    .header(header::USER_AGENT, "Chrome/135.0")
                    .body(Body::from(r#"{"password":"test-password"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok_login.status(), StatusCode::OK);
        let set_cookie = ok_login
            .headers()
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_owned();

        let resp = app
            .oneshot(
                Request::builder()
                    .uri("/api/login-attempts")
                    .header(header::COOKIE, set_cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["counts"]["total"], 2);
        assert_eq!(json["counts"]["succeeded"], 1);
        assert_eq!(json["counts"]["failed"], 1);
        assert_eq!(json["counts"]["blocked"], 0);
        let attempts = json["attempts"].as_array().unwrap();
        assert_eq!(attempts.len(), 2);
        assert_eq!(attempts[0]["outcome"], "succeeded");
        assert_eq!(attempts[0]["user_agent"], "Chrome/135.0");
        assert_eq!(attempts[1]["outcome"], "invalid_credentials");
        assert_eq!(attempts[1]["user_agent"], "BadBot/1.0");
    }
}
