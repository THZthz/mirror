use std::fs;
use std::future::Ready;
use std::io;
use std::path::{Path, PathBuf};

use axum_server::accept::Accept;
use axum_server::tls_rustls::RustlsConfig;
use rcgen::{CertificateParams, DistinguishedName, DnType, KeyPair};
use socket2::SockRef;
use thiserror::Error;
use tokio::net::TcpStream;
use tracing::{debug, info, warn};

const CERT_FILENAME: &str = "cert.pem";
const KEY_FILENAME: &str = "key.pem";
const SANS_FILENAME: &str = "sans.txt";

/// Bounded kernel TCP send buffer (256 KiB) to prevent bufferbloat over ~24 Mbps tunnels.
const BOUNDED_TCP_SEND_BUF_BYTES: usize = 256 * 1024;

#[derive(Debug, Error)]
pub enum TlsError {
    #[error("failed to create or access TLS data directory {path}: {source}")]
    Io { path: PathBuf, source: io::Error },
    #[error("failed to generate self-signed TLS certificate: {0}")]
    CertGen(#[from] rcgen::Error),
    #[error("failed to load rustls server configuration: {0}")]
    Rustls(io::Error),
}

#[derive(Debug, Clone)]
pub struct PersistedCertPaths {
    pub cert_path: PathBuf,
    pub key_path: PathBuf,
    pub regenerated: bool,
}

fn normalize_sans(raw_sans: &[String]) -> Vec<String> {
    let mut sans: Vec<String> = raw_sans
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    if sans.is_empty() {
        sans.push("localhost".to_owned());
        sans.push("127.0.0.1".to_owned());
    }
    sans.sort();
    sans.dedup();
    sans
}

/// Ensures a self-signed certificate and private key exist on disk for the requested SANs.
///
/// Reuses the persisted certificate whenever `cert.pem`, `key.pem`, and `sans.txt` match the
/// normalized SAN list so browsers do not face repeated certificate trust prompts across restarts.
pub fn ensure_persisted_self_signed_cert(
    data_dir: &Path,
    raw_sans: &[String],
) -> Result<PersistedCertPaths, TlsError> {
    fs::create_dir_all(data_dir).map_err(|source| TlsError::Io {
        path: data_dir.to_path_buf(),
        source,
    })?;

    let sans = normalize_sans(raw_sans);
    let sans_marker = sans.join("\n");

    let cert_path = data_dir.join(CERT_FILENAME);
    let key_path = data_dir.join(KEY_FILENAME);
    let sans_path = data_dir.join(SANS_FILENAME);

    if cert_path.is_file()
        && key_path.is_file()
        && let Ok(existing_sans) = fs::read_to_string(&sans_path)
        && existing_sans.trim() == sans_marker
    {
        #[cfg(unix)]
        tighten_private_key_permissions(&key_path);
        return Ok(PersistedCertPaths {
            cert_path,
            key_path,
            regenerated: false,
        });
    }

    let mut params = CertificateParams::new(sans.clone())?;
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, "Mirror Remote Desktop");
    params.distinguished_name = dn;

    let key_pair = KeyPair::generate()?;
    let cert = params.self_signed(&key_pair)?;

    fs::write(&cert_path, cert.pem()).map_err(|source| TlsError::Io {
        path: cert_path.clone(),
        source,
    })?;
    write_private_key_file(&key_path, key_pair.serialize_pem().as_bytes()).map_err(|source| {
        warn!(path = %key_path.display(), error = %source, "failed to write TLS private key with restricted permissions");
        TlsError::Io {
            path: key_path.clone(),
            source,
        }
    })?;
    fs::write(&sans_path, format!("{sans_marker}\n")).map_err(|source| TlsError::Io {
        path: sans_path,
        source,
    })?;

    info!(
        cert = %cert_path.display(),
        sans = ?sans,
        "generated persisted self-signed TLS certificate"
    );

    Ok(PersistedCertPaths {
        cert_path,
        key_path,
        regenerated: true,
    })
}

fn write_private_key_file(path: &Path, pem: &[u8]) -> io::Result<()> {
    use std::io::Write;
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path)?;
    file.write_all(pem)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

#[cfg(unix)]
fn tighten_private_key_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    match fs::metadata(path) {
        Ok(meta) => {
            let mode = meta.permissions().mode() & 0o777;
            if mode != 0o600
                && let Err(err) = fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            {
                warn!(
                    path = %path.display(),
                    mode = format!("{mode:o}"),
                    error = %err,
                    "failed to tighten existing TLS private key permissions to 0600"
                );
            }
        }
        Err(err) => {
            warn!(
                path = %path.display(),
                error = %err,
                "failed to inspect existing TLS private key permissions"
            );
        }
    }
}

pub async fn load_or_generate_rustls_config(
    data_dir: &Path,
    raw_sans: &[String],
) -> Result<(RustlsConfig, PersistedCertPaths), TlsError> {
    let paths = ensure_persisted_self_signed_cert(data_dir, raw_sans)?;
    let rustls_config = RustlsConfig::from_pem_file(&paths.cert_path, &paths.key_path)
        .await
        .map_err(TlsError::Rustls)?;
    Ok((rustls_config, paths))
}

/// Applies low-latency socket options (`TCP_NODELAY` and bounded send buffer) to accepted sockets.
#[derive(Clone, Copy, Debug, Default)]
pub struct LowLatencyTcpAcceptor;

impl LowLatencyTcpAcceptor {
    pub fn configure_stream(stream: &TcpStream) -> io::Result<()> {
        stream.set_nodelay(true)?;
        // Best-effort bounded send buffer to limit TCP queue buildup over single-port tunnels.
        let sock = SockRef::from(stream);
        if let Err(err) = sock.set_send_buffer_size(BOUNDED_TCP_SEND_BUF_BYTES) {
            debug!(error = %err, bytes = BOUNDED_TCP_SEND_BUF_BYTES, "failed to cap TCP send buffer size");
        }
        Ok(())
    }
}

impl<S> Accept<TcpStream, S> for LowLatencyTcpAcceptor {
    type Stream = TcpStream;
    type Service = S;
    type Future = Ready<io::Result<(Self::Stream, Self::Service)>>;

    fn accept(&self, stream: TcpStream, service: S) -> Self::Future {
        std::future::ready(Self::configure_stream(&stream).map(|()| (stream, service)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mirror-tls-test-{name}-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn persists_and_reuses_cert_until_sans_change() {
        let dir = temp_dir("reuse");
        let sans = vec!["localhost".into(), "127.0.0.1".into()];

        let (_, first) = load_or_generate_rustls_config(&dir, &sans)
            .await
            .expect("generate initial cert");
        assert!(first.regenerated);
        let cert_before = fs::read_to_string(&first.cert_path).unwrap();

        let (_, second) = load_or_generate_rustls_config(&dir, &sans)
            .await
            .expect("reuse persisted cert");
        assert!(!second.regenerated);
        let cert_after = fs::read_to_string(&second.cert_path).unwrap();
        assert_eq!(cert_before, cert_after);

        let updated_sans = vec![
            "localhost".into(),
            "127.0.0.1".into(),
            "tunnel.example.com".into(),
        ];
        let (_, third) = load_or_generate_rustls_config(&dir, &updated_sans)
            .await
            .expect("regenerate cert for new SANs");
        assert!(third.regenerated);
        let cert_updated = fs::read_to_string(&third.cert_path).unwrap();
        assert_ne!(cert_before, cert_updated);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn reuses_existing_key_and_tightens_permissions_to_0600() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("key-perms");
        let sans = vec!["localhost".to_owned(), "127.0.0.1".to_owned()];
        let first = ensure_persisted_self_signed_cert(&dir, &sans).unwrap();
        assert!(first.regenerated);

        fs::set_permissions(&first.key_path, fs::Permissions::from_mode(0o644)).unwrap();
        let reused = ensure_persisted_self_signed_cert(&dir, &sans).unwrap();
        assert!(!reused.regenerated);

        let mode = fs::metadata(&reused.key_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let _ = fs::remove_dir_all(&dir);
    }
}
