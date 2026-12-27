use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::{Argon2, Params};
use axum::http::{HeaderMap, Uri, header};
use hmac::{Hmac, Mac};
use rand::RngCore;
use sha1::Sha1;
use sha2::Sha256;
use subtle::ConstantTimeEq;
use tracing::{debug, info, warn};

type HmacSha256 = Hmac<Sha256>;
type HmacSha1 = Hmac<Sha1>;

const TOTP_PERIOD_SECS: u64 = 30;
const TOTP_DIGITS: u32 = 6;

pub const SESSION_COOKIE_NAME: &str = "mirror_session";

pub const MAX_CONCURRENT_LOGINS: usize = 4;

const SESSION_TTL_SECS: u64 = 7 * 24 * 60 * 60;
const RATE_LIMIT_WINDOW: Duration = Duration::from_secs(60);
const RATE_LIMIT_MAX_FAILURES: usize = 5;
const MAX_LOCKOUT_SECS: u64 = 15 * 60;
const STREAK_RESET_WINDOW: Duration = Duration::from_secs(30 * 60);
const MAX_REVOKED_SESSIONS: usize = 10_000;
const MAX_TRACKED_CLIENTS: usize = 4_096;

#[derive(Debug)]
struct ClientAttemptState {
    failures: VecDeque<Instant>,
    in_flight: usize,
    consecutive_failures: u32,
    locked_until: Option<Instant>,
    last_activity: Instant,
}

impl ClientAttemptState {
    fn new(now: Instant) -> Self {
        Self {
            failures: VecDeque::new(),
            in_flight: 0,
            consecutive_failures: 0,
            locked_until: None,
            last_activity: now,
        }
    }

    fn is_idle_and_expired(&self, now: Instant) -> bool {
        self.in_flight == 0
            && self.failures.is_empty()
            && self.locked_until.is_none_or(|until| until <= now)
            && now.saturating_duration_since(self.last_activity) >= STREAK_RESET_WINDOW
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginOutcome {
    Authenticated,
    InvalidPassword,
    RateLimited { retry_after_secs: u64 },
}

/// RFC 6238 TOTP verifier (HMAC-SHA1, 6 digits, 30s period, ±1 step skew) with replay protection.
struct TotpVerifier {
    secret: Vec<u8>,
    last_used_step: Mutex<Option<u64>>,
}

impl TotpVerifier {
    fn new(secret: Vec<u8>) -> Self {
        Self {
            secret,
            last_used_step: Mutex::new(None),
        }
    }

    fn verify(&self, code: &str) -> bool {
        self.verify_at(code, unix_now_secs())
    }

    fn verify_at(&self, code: &str, now_secs: u64) -> bool {
        let trimmed: String = code.chars().filter(|c| !c.is_ascii_whitespace()).collect();
        if trimmed.len() != TOTP_DIGITS as usize || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        let current_step = now_secs / TOTP_PERIOD_SECS;
        let candidates = [
            current_step.saturating_sub(1),
            current_step,
            current_step.saturating_add(1),
        ];

        let mut matched_step: Option<u64> = None;
        for step in candidates {
            let expected = compute_totp_code(&self.secret, step);
            if bool::from(expected.as_bytes().ct_eq(trimmed.as_bytes())) {
                matched_step = Some(step);
                break;
            }
        }

        let Some(step) = matched_step else {
            return false;
        };

        let mut last_used = self.last_used_step.lock().expect("totp replay lock");
        if last_used.is_some_and(|used| step <= used) {
            return false;
        }
        *last_used = Some(step);
        true
    }
}

fn compute_totp_code(secret: &[u8], counter: u64) -> String {
    let mut mac = HmacSha1::new_from_slice(secret).expect("HMAC-SHA1 accepts any key size");
    mac.update(&counter.to_be_bytes());
    let digest = mac.finalize().into_bytes();
    let offset = (digest[digest.len() - 1] & 0x0f) as usize;
    let binary = ((u32::from(digest[offset]) & 0x7f) << 24)
        | (u32::from(digest[offset + 1]) << 16)
        | (u32::from(digest[offset + 2]) << 8)
        | u32::from(digest[offset + 3]);
    let otp = binary % 10u32.pow(TOTP_DIGITS);
    format!("{otp:06}")
}

/// Manages password verification, optional TOTP MFA, HMAC-signed session cookies, revocation, and login rate limits.
pub struct AuthManager {
    password_hash: String,
    totp: Option<TotpVerifier>,
    signing_key: [u8; 32],
    secure_cookie: bool,
    /// Maps revoked session ID -> expiration unix timestamp (seconds).
    revoked_sessions: Mutex<HashMap<String, u64>>,
    failed_attempts: Mutex<HashMap<String, ClientAttemptState>>,
}

impl AuthManager {
    pub fn new(password: &str, secure_cookie: bool) -> Self {
        Self::with_totp(password, secure_cookie, None)
    }

    pub fn with_totp(password: &str, secure_cookie: bool, totp_secret: Option<Vec<u8>>) -> Self {
        let password_hash = if password.starts_with("$argon2") && PasswordHash::new(password).is_ok()
        {
            password.to_owned()
        } else {
            hash_password(password)
        };

        let mut signing_key = [0u8; 32];
        rand::rng().fill_bytes(&mut signing_key);

        Self {
            password_hash,
            totp: totp_secret.map(TotpVerifier::new),
            signing_key,
            secure_cookie,
            revoked_sessions: Mutex::new(HashMap::new()),
            failed_attempts: Mutex::new(HashMap::new()),
        }
    }

    pub fn totp_required(&self) -> bool {
        self.totp.is_some()
    }

    /// Fast-path check for whether `client_key` is currently locked out or at its rate-limit cap,
    /// without reserving an in-flight slot or running password verification.
    pub fn check_rate_limit(&self, client_key: &str) -> Option<u64> {
        self.check_rate_limit_at(client_key, Instant::now())
    }

    fn check_rate_limit_at(&self, client_key: &str, now: Instant) -> Option<u64> {
        let mut attempts = self.failed_attempts.lock().expect("rate limit lock");
        let state = attempts.get_mut(client_key)?;
        evaluate_rate_limit(client_key, state, now)
    }

    pub fn verify_login(&self, client_key: &str, candidate: &str) -> LoginOutcome {
        self.verify_login_with_totp(client_key, candidate, None)
    }

    pub fn verify_login_with_totp(
        &self,
        client_key: &str,
        candidate: &str,
        totp_code: Option<&str>,
    ) -> LoginOutcome {
        self.verify_login_at(client_key, candidate, totp_code, Instant::now())
    }

    fn verify_login_at(
        &self,
        client_key: &str,
        candidate: &str,
        totp_code: Option<&str>,
        now: Instant,
    ) -> LoginOutcome {
        {
            let mut attempts = self.failed_attempts.lock().expect("rate limit lock");
            cleanup_failed_attempts(&mut attempts, now);
            let state = attempts
                .entry(client_key.to_owned())
                .or_insert_with(|| ClientAttemptState::new(now));

            if let Some(retry_after_secs) = evaluate_rate_limit(client_key, state, now) {
                return LoginOutcome::RateLimited { retry_after_secs };
            }

            state.in_flight += 1;
            state.last_activity = now;
        }

        struct InFlightGuard<'a> {
            attempts: &'a Mutex<HashMap<String, ClientAttemptState>>,
            client_key: &'a str,
            armed: bool,
        }
        impl Drop for InFlightGuard<'_> {
            fn drop(&mut self) {
                if !self.armed {
                    return;
                }
                if let Ok(mut attempts) = self.attempts.lock()
                    && let Some(state) = attempts.get_mut(self.client_key)
                {
                    state.in_flight = state.in_flight.saturating_sub(1);
                }
            }
        }

        let mut guard = InFlightGuard {
            attempts: &self.failed_attempts,
            client_key,
            armed: true,
        };

        let password_valid = verify_password_hash(&self.password_hash, candidate);
        let valid = password_valid
            && match &self.totp {
                Some(verifier) => totp_code.is_some_and(|code| verifier.verify(code)),
                None => true,
            };

        let mut attempts = self.failed_attempts.lock().expect("rate limit lock");
        guard.armed = false;
        if let Some(state) = attempts.get_mut(client_key) {
            state.in_flight = state.in_flight.saturating_sub(1);
        }

        if valid {
            if attempts.get(client_key).is_none_or(|s| s.in_flight == 0) {
                attempts.remove(client_key);
            } else if let Some(state) = attempts.get_mut(client_key) {
                state.failures.clear();
                state.consecutive_failures = 0;
                state.locked_until = None;
            }
            info!(client = %client_key, "login succeeded");
            LoginOutcome::Authenticated
        } else {
            let state = attempts
                .entry(client_key.to_owned())
                .or_insert_with(|| ClientAttemptState::new(now));
            prune_old(&mut state.failures, now);
            state.failures.push_back(now);
            state.last_activity = now;
            state.consecutive_failures = state.consecutive_failures.saturating_add(1);
            if state.failures.len() >= RATE_LIMIT_MAX_FAILURES {
                let lockout_secs = compute_lockout_secs(state.consecutive_failures);
                state.locked_until = Some(now + Duration::from_secs(lockout_secs));
                warn!(
                    client = %client_key,
                    recent_failures = state.failures.len(),
                    consecutive_failures = state.consecutive_failures,
                    lockout_secs,
                    "login failed: invalid password (lockout engaged)"
                );
            } else {
                warn!(
                    client = %client_key,
                    recent_failures = state.failures.len(),
                    consecutive_failures = state.consecutive_failures,
                    "login failed: invalid password"
                );
            }
            LoginOutcome::InvalidPassword
        }
    }

    pub fn issue_session_cookie(&self) -> String {
        let mut sid_bytes = [0u8; 16];
        rand::rng().fill_bytes(&mut sid_bytes);
        let sid = hex::encode(sid_bytes);
        let issued_at = unix_now_secs();
        let payload = format!("{sid}.{issued_at}");
        let sig = self.sign(&payload);
        let token = format!("{payload}.{sig}");
        self.format_cookie(&token, SESSION_TTL_SECS)
    }

    pub fn clear_session_cookie(&self) -> String {
        self.format_cookie("", 0)
    }

    pub fn revoke_from_headers(&self, headers: &HeaderMap) {
        let Some(token) = extract_cookie(headers, SESSION_COOKIE_NAME) else {
            debug!("logout called without session cookie");
            return;
        };
        let now = unix_now_secs();
        let Some((sid, expires_at)) = self.verify_token_parts(&token, now) else {
            warn!("ignored revoke request with invalid or expired session cookie");
            return;
        };
        let mut revoked = self.revoked_sessions.lock().expect("revoked lock");
        cleanup_revoked_sessions(&mut revoked, now);
        revoked.insert(sid.to_owned(), expires_at);
        info!(revoked_count = revoked.len(), "revoked authenticated session cookie");
    }

    pub fn is_authenticated(&self, headers: &HeaderMap) -> bool {
        extract_cookie(headers, SESSION_COOKIE_NAME)
            .is_some_and(|token| self.validate_token(&token))
    }

    pub(super) fn authenticated_session_id(&self, headers: &HeaderMap) -> Option<String> {
        let token = extract_cookie(headers, SESSION_COOKIE_NAME)?;
        self.valid_session_id(&token).map(str::to_owned)
    }

    pub fn validate_token(&self, token: &str) -> bool {
        self.valid_session_id(token).is_some()
    }

    fn valid_session_id<'a>(&self, token: &'a str) -> Option<&'a str> {
        let (sid, _) = self.verify_token_parts(token, unix_now_secs())?;
        let revoked = self.revoked_sessions.lock().expect("revoked lock");
        (!revoked.contains_key(sid)).then_some(sid)
    }

    /// Parses and verifies signature & expiry of a session token without touching revocation state.
    fn verify_token_parts<'a>(&self, token: &'a str, now_secs: u64) -> Option<(&'a str, u64)> {
        let mut parts = token.split('.');
        let (Some(sid), Some(issued_str), Some(sig_hex), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return None;
        };

        let issued_at = issued_str.parse::<u64>().ok()?;
        if now_secs.saturating_sub(issued_at) > SESSION_TTL_SECS {
            return None;
        }

        let payload = format!("{sid}.{issued_str}");
        let provided_sig = hex::decode(sig_hex).ok()?;
        let mut mac =
            HmacSha256::new_from_slice(&self.signing_key).expect("HMAC accepts any key size");
        mac.update(payload.as_bytes());
        mac.verify_slice(&provided_sig).ok()?;

        Some((sid, issued_at.saturating_add(SESSION_TTL_SECS)))
    }

    fn sign(&self, payload: &str) -> String {
        let mut mac =
            HmacSha256::new_from_slice(&self.signing_key).expect("HMAC accepts any key size");
        mac.update(payload.as_bytes());
        hex::encode(mac.finalize().into_bytes())
    }

    fn format_cookie(&self, value: &str, max_age: u64) -> String {
        let secure_attr = if self.secure_cookie { "; Secure" } else { "" };
        format!(
            "{SESSION_COOKIE_NAME}={value}; Path=/; HttpOnly; SameSite=Strict; Max-Age={max_age}{secure_attr}"
        )
    }
}

/// Validates that a WebSocket upgrade request comes from the same origin as the HTTP `Host` header.
pub fn validate_websocket_origin(headers: &HeaderMap) -> bool {
    let Some(origin_val) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Some(host_val) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Ok(origin_uri) = origin_val.parse::<Uri>() else {
        return false;
    };
    let Some(scheme) = origin_uri.scheme_str() else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return false;
    }
    let Some(origin_authority) = origin_uri.authority() else {
        return false;
    };

    normalize_authority(origin_authority.as_str(), scheme)
        == normalize_authority(host_val, scheme)
}

fn normalize_authority(raw: &str, scheme: &str) -> String {
    let trimmed = raw.trim().to_ascii_lowercase();
    let default_port = if scheme.eq_ignore_ascii_case("https") {
        ":443"
    } else {
        ":80"
    };
    if let Some(stripped) = trimmed.strip_suffix(default_port) {
        stripped.to_owned()
    } else {
        trimmed
    }
}

fn extract_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    for raw in headers.get_all(header::COOKIE) {
        let Ok(cookie_header) = raw.to_str() else {
            continue;
        };
        for pair in cookie_header.split(';') {
            let trimmed = pair.trim();
            if let Some((k, v)) = trimmed.split_once('=')
                && k.trim() == name
            {
                return Some(v.trim().to_owned());
            }
        }
    }
    None
}

fn evaluate_rate_limit(
    client_key: &str,
    state: &mut ClientAttemptState,
    now: Instant,
) -> Option<u64> {
    if state.in_flight == 0
        && state.locked_until.is_none_or(|until| until <= now)
        && now.saturating_duration_since(state.last_activity) >= STREAK_RESET_WINDOW
    {
        state.consecutive_failures = 0;
        state.failures.clear();
        state.locked_until = None;
    }

    prune_old(&mut state.failures, now);

    if let Some(until) = state.locked_until {
        if until > now {
            let retry_after = until.saturating_duration_since(now).as_secs().max(1);
            warn!(
                client = %client_key,
                retry_after_secs = retry_after,
                consecutive_failures = state.consecutive_failures,
                "login lockout active"
            );
            return Some(retry_after);
        }
        state.locked_until = None;
    }

    if state.failures.len().saturating_add(state.in_flight) >= RATE_LIMIT_MAX_FAILURES {
        let retry_after = if let Some(oldest) = state.failures.front().copied() {
            RATE_LIMIT_WINDOW
                .saturating_sub(now.saturating_duration_since(oldest))
                .as_secs()
                .max(1)
        } else {
            1
        };
        warn!(
            client = %client_key,
            retry_after_secs = retry_after,
            attempts = state.failures.len(),
            in_flight = state.in_flight,
            "login rate limit triggered"
        );
        return Some(retry_after);
    }

    None
}

fn prune_old(history: &mut VecDeque<Instant>, now: Instant) {
    while let Some(&front) = history.front() {
        if now.saturating_duration_since(front) >= RATE_LIMIT_WINDOW {
            history.pop_front();
        } else {
            break;
        }
    }
}

fn compute_lockout_secs(consecutive_failures: u32) -> u64 {
    let tier = (consecutive_failures / RATE_LIMIT_MAX_FAILURES as u32)
        .saturating_sub(1)
        .min(4);
    RATE_LIMIT_WINDOW
        .as_secs()
        .saturating_mul(1u64 << tier)
        .min(MAX_LOCKOUT_SECS)
}

fn cleanup_failed_attempts(attempts: &mut HashMap<String, ClientAttemptState>, now: Instant) {
    let before = attempts.len();
    if before < MAX_TRACKED_CLIENTS / 2 {
        return;
    }
    attempts.retain(|_, state| {
        prune_old(&mut state.failures, now);
        !state.is_idle_and_expired(now)
    });
    if attempts.len() >= MAX_TRACKED_CLIENTS {
        // Evict the oldest-activity idle entries to maintain a hard memory bound.
        let mut by_latest: Vec<(String, Instant)> = attempts
            .iter()
            .filter(|(_, state)| state.in_flight == 0)
            .map(|(k, state)| (k.clone(), state.last_activity))
            .collect();
        by_latest.sort_by_key(|(_, t)| *t);
        let to_drop = attempts.len().saturating_sub(MAX_TRACKED_CLIENTS / 2);
        for (k, _) in by_latest.into_iter().take(to_drop) {
            attempts.remove(&k);
        }
    }
    let removed = before.saturating_sub(attempts.len());
    if removed > 0 {
        debug!(removed, remaining = attempts.len(), "pruned login rate-limit entries");
    }
}

fn cleanup_revoked_sessions(revoked: &mut HashMap<String, u64>, now_secs: u64) {
    let before = revoked.len();
    revoked.retain(|_, expires_at| *expires_at > now_secs);
    if revoked.len() >= MAX_REVOKED_SESSIONS {
        let mut by_expiry: Vec<(String, u64)> =
            revoked.iter().map(|(k, v)| (k.clone(), *v)).collect();
        by_expiry.sort_by_key(|(_, exp)| *exp);
        let to_drop = revoked.len().saturating_sub(MAX_REVOKED_SESSIONS / 2);
        for (k, _) in by_expiry.into_iter().take(to_drop) {
            revoked.remove(&k);
        }
    }
    let removed = before.saturating_sub(revoked.len());
    if removed > 0 {
        debug!(removed, remaining = revoked.len(), "pruned expired revoked sessions");
    }
}

fn unix_now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn hash_password(password: &str) -> String {
    // Low-latency Argon2id parameters appropriate for interactive host login.
    let params = Params::new(19 * 1024, 2, 1, None).expect("valid Argon2 parameters");
    let argon2 = Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params);
    let mut salt_bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut salt_bytes);
    let salt = SaltString::encode_b64(&salt_bytes).expect("valid base64 salt");
    argon2
        .hash_password(password.as_bytes(), &salt)
        .expect("Argon2 hash failed")
        .to_string()
}

fn verify_password_hash(stored_hash: &str, candidate: &str) -> bool {
    let Ok(parsed) = PasswordHash::new(stored_hash) else {
        return false;
    };
    Argon2::default()
        .verify_password(candidate.as_bytes(), &parsed)
        .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn validates_and_revokes_session_cookies() {
        let auth = AuthManager::new("correct-horse-battery", true);
        let set_cookie = auth.issue_session_cookie();
        assert!(set_cookie.contains("HttpOnly"));
        assert!(set_cookie.contains("SameSite=Strict"));
        assert!(set_cookie.contains("Secure"));

        let cookie_pair = set_cookie.split(';').next().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, HeaderValue::from_str(cookie_pair).unwrap());

        assert!(auth.is_authenticated(&headers));
        auth.revoke_from_headers(&headers);
        assert!(!auth.is_authenticated(&headers));
    }

    #[test]
    fn ignores_forged_cookie_revocation_and_prunes_expired_entries() {
        let auth = AuthManager::new("correct-horse-battery", false);
        let mut forged = HeaderMap::new();
        forged.insert(
            header::COOKIE,
            HeaderValue::from_str("mirror_session=deadbeef.9999999999.00").unwrap(),
        );
        auth.revoke_from_headers(&forged);
        assert!(auth.revoked_sessions.lock().unwrap().is_empty());

        let now = unix_now_secs();
        {
            let mut revoked = auth.revoked_sessions.lock().unwrap();
            revoked.insert("expired-sid".to_owned(), now.saturating_sub(1));
            revoked.insert("active-sid".to_owned(), now.saturating_add(60));
            cleanup_revoked_sessions(&mut revoked, now);
            assert!(!revoked.contains_key("expired-sid"));
            assert!(revoked.contains_key("active-sid"));
        }
    }

    #[test]
    fn enforces_login_rate_limiting() {
        let auth = AuthManager::new("top-secret", false);
        for _ in 0..RATE_LIMIT_MAX_FAILURES {
            assert_eq!(
                auth.verify_login("10.0.0.5", "wrong"),
                LoginOutcome::InvalidPassword
            );
        }
        assert!(matches!(
            auth.verify_login("10.0.0.5", "top-secret"),
            LoginOutcome::RateLimited { .. }
        ));
        // A different client is unaffected.
        assert_eq!(
            auth.verify_login("10.0.0.6", "top-secret"),
            LoginOutcome::Authenticated
        );
    }

    #[test]
    fn validates_websocket_same_origin() {
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_static("mirror.local:8443"));
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("https://mirror.local:8443"),
        );
        assert!(validate_websocket_origin(&headers));

        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("https://evil.example"),
        );
        assert!(!validate_websocket_origin(&headers));

        headers.remove(header::ORIGIN);
        assert!(!validate_websocket_origin(&headers));

        // Default HTTPS port normalization.
        headers.insert(header::HOST, HeaderValue::from_static("mirror.example.com"));
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("https://mirror.example.com:443"),
        );
        assert!(validate_websocket_origin(&headers));
    }

    #[test]
    fn concurrent_login_burst_cannot_bypass_rate_limit() {
        use std::sync::{Arc, Barrier};

        let auth = Arc::new(AuthManager::new("top-secret", false));
        let threads = 12;
        let barrier = Arc::new(Barrier::new(threads));
        let mut handles = Vec::with_capacity(threads);

        for _ in 0..threads {
            let auth = Arc::clone(&auth);
            let barrier = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                auth.verify_login("127.0.0.1", "wrong-password")
            }));
        }

        let mut invalid = 0;
        let mut limited = 0;
        for h in handles {
            match h.join().unwrap() {
                LoginOutcome::InvalidPassword => invalid += 1,
                LoginOutcome::RateLimited { .. } => limited += 1,
                LoginOutcome::Authenticated => panic!("unexpected auth success"),
            }
        }
        assert_eq!(invalid, RATE_LIMIT_MAX_FAILURES);
        assert_eq!(limited, threads - RATE_LIMIT_MAX_FAILURES);
    }

    #[test]
    fn exponential_backoff_escalates_and_resets_on_success() {
        let auth = AuthManager::new("top-secret", false);
        let t0 = Instant::now();

        // First streak: 5 failures -> 60s lockout.
        for _ in 0..RATE_LIMIT_MAX_FAILURES {
            assert_eq!(
                auth.verify_login_at("10.0.0.9", "wrong", None, t0),
                LoginOutcome::InvalidPassword
            );
        }
        assert!(matches!(
            auth.verify_login_at("10.0.0.9", "wrong", None, t0),
            LoginOutcome::RateLimited { retry_after_secs } if retry_after_secs == 60
        ));

        // Second streak right after 60s window expires -> 120s lockout.
        let t1 = t0 + Duration::from_secs(61);
        for _ in 0..RATE_LIMIT_MAX_FAILURES {
            assert_eq!(
                auth.verify_login_at("10.0.0.9", "wrong", None, t1),
                LoginOutcome::InvalidPassword
            );
        }
        assert!(matches!(
            auth.verify_login_at("10.0.0.9", "wrong", None, t1),
            LoginOutcome::RateLimited { retry_after_secs } if retry_after_secs == 120
        ));

        // After lockout expires, valid login clears streak.
        let t2 = t1 + Duration::from_secs(121);
        assert_eq!(
            auth.verify_login_at("10.0.0.9", "top-secret", None, t2),
            LoginOutcome::Authenticated
        );
        assert!(auth.failed_attempts.lock().unwrap().is_empty());
    }

    #[test]
    fn totp_matches_rfc6238_vector_allows_skew_and_blocks_replay() {
        // RFC 6238 Appendix B SHA-1 test secret: ASCII "12345678901234567890"
        let secret = b"12345678901234567890".to_vec();
        // At t = 59 (step 1), RFC 6238 SHA-1 8-digit value is 94287082 -> 6-digit is 287082.
        assert_eq!(compute_totp_code(&secret, 59 / 30), "287082");

        let verifier = TotpVerifier::new(secret.clone());
        assert!(!verifier.verify_at("000000", 59));
        // Valid at exact step 1.
        assert!(verifier.verify_at("287082", 59));
        // Replay within the same step must be rejected.
        assert!(!verifier.verify_at("287082", 59));

        // Next step (step 2) accepted even with +1 step clock skew (at t = 59, step 1).
        let step2_code = compute_totp_code(&secret, 2);
        assert!(verifier.verify_at(&step2_code, 59));
        assert!(!verifier.verify_at(&step2_code, 60));
    }

    #[test]
    fn auth_manager_enforces_totp_when_configured() {
        let secret = b"12345678901234567890".to_vec();
        let auth = AuthManager::with_totp("top-secret", true, Some(secret.clone()));
        assert!(auth.totp_required());

        // Right password without TOTP fails.
        assert_eq!(
            auth.verify_login_with_totp("10.0.0.1", "top-secret", None),
            LoginOutcome::InvalidPassword
        );
        // Wrong TOTP fails.
        assert_eq!(
            auth.verify_login_with_totp("10.0.0.1", "top-secret", Some("000000")),
            LoginOutcome::InvalidPassword
        );
        // Valid current TOTP succeeds.
        let code = compute_totp_code(&secret, unix_now_secs() / TOTP_PERIOD_SECS);
        assert_eq!(
            auth.verify_login_with_totp("10.0.0.1", "top-secret", Some(&code)),
            LoginOutcome::Authenticated
        );
    }
}
