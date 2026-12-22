use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::{Argon2, Params};
use axum::http::{HeaderMap, Uri, header};
use hmac::{Hmac, Mac};
use rand::RngCore;
use sha2::Sha256;

type HmacSha256 = Hmac<Sha256>;

pub const SESSION_COOKIE_NAME: &str = "mirror_session";

const SESSION_TTL_SECS: u64 = 7 * 24 * 60 * 60;
const RATE_LIMIT_WINDOW: Duration = Duration::from_secs(60);
const RATE_LIMIT_MAX_FAILURES: usize = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginOutcome {
    Authenticated,
    InvalidPassword,
    RateLimited { retry_after_secs: u64 },
}

/// Manages password verification, HMAC-signed session cookies, revocation, and login rate limits.
pub struct AuthManager {
    password_hash: String,
    signing_key: [u8; 32],
    secure_cookie: bool,
    revoked_sessions: Mutex<HashSet<String>>,
    failed_attempts: Mutex<HashMap<String, VecDeque<Instant>>>,
}

impl AuthManager {
    pub fn new(password: &str, secure_cookie: bool) -> Self {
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
            signing_key,
            secure_cookie,
            revoked_sessions: Mutex::new(HashSet::new()),
            failed_attempts: Mutex::new(HashMap::new()),
        }
    }

    pub fn verify_login(&self, client_key: &str, candidate: &str) -> LoginOutcome {
        let now = Instant::now();
        {
            let mut attempts = self.failed_attempts.lock().expect("rate limit lock");
            let history = attempts.entry(client_key.to_owned()).or_default();
            prune_old(history, now);
            if history.len() >= RATE_LIMIT_MAX_FAILURES {
                let oldest = history.front().copied().unwrap_or(now);
                let retry_after = RATE_LIMIT_WINDOW
                    .saturating_sub(now.saturating_duration_since(oldest))
                    .as_secs()
                    .max(1);
                return LoginOutcome::RateLimited {
                    retry_after_secs: retry_after,
                };
            }
        }

        let valid = verify_password_hash(&self.password_hash, candidate);
        let mut attempts = self.failed_attempts.lock().expect("rate limit lock");
        if valid {
            attempts.remove(client_key);
            LoginOutcome::Authenticated
        } else {
            let history = attempts.entry(client_key.to_owned()).or_default();
            prune_old(history, now);
            history.push_back(now);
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
        if let Some(token) = extract_cookie(headers, SESSION_COOKIE_NAME)
            && let Some(sid) = token.split('.').next()
        {
            let mut revoked = self.revoked_sessions.lock().expect("revoked lock");
            revoked.insert(sid.to_owned());
        }
    }

    pub fn is_authenticated(&self, headers: &HeaderMap) -> bool {
        let Some(token) = extract_cookie(headers, SESSION_COOKIE_NAME) else {
            return false;
        };
        self.validate_token(&token)
    }

    pub fn validate_token(&self, token: &str) -> bool {
        let mut parts = token.split('.');
        let (Some(sid), Some(issued_str), Some(sig_hex), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return false;
        };

        let Ok(issued_at) = issued_str.parse::<u64>() else {
            return false;
        };
        let now = unix_now_secs();
        if now.saturating_sub(issued_at) > SESSION_TTL_SECS {
            return false;
        }

        let payload = format!("{sid}.{issued_str}");
        let Ok(provided_sig) = hex::decode(sig_hex) else {
            return false;
        };
        let mut mac =
            HmacSha256::new_from_slice(&self.signing_key).expect("HMAC accepts any key size");
        mac.update(payload.as_bytes());
        if mac.verify_slice(&provided_sig).is_err() {
            return false;
        }

        let revoked = self.revoked_sessions.lock().expect("revoked lock");
        !revoked.contains(sid)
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

fn prune_old(history: &mut VecDeque<Instant>, now: Instant) {
    while let Some(&front) = history.front() {
        if now.saturating_duration_since(front) >= RATE_LIMIT_WINDOW {
            history.pop_front();
        } else {
            break;
        }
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
}
