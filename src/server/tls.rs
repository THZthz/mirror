use std::fs;
use std::future::Ready;
use std::io;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use axum_server::accept::Accept;
use axum_server::tls_rustls::RustlsConfig;
use rcgen::{CertificateParams, DistinguishedName, DnType, KeyPair};
use socket2::SockRef;
use thiserror::Error;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tracing::{debug, info, warn};

const CERT_FILENAME: &str = "cert.pem";
const KEY_FILENAME: &str = "key.pem";
const SANS_FILENAME: &str = "sans.txt";

/// Bounded kernel TCP send buffer (256 KiB) to prevent bufferbloat over ~24 Mbps tunnels.
const BOUNDED_TCP_SEND_BUF_BYTES: usize = 256 * 1024;

/// Maximum concurrent TCP connections accepted by the host server.
pub const MAX_CONCURRENT_CONNECTIONS: usize = 64;

/// Timeout for reading HTTP/1 request headers and waiting for the first request on a connection.
pub const HTTP_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);

/// Timeout for completing the TLS handshake on an incoming connection.
pub const TLS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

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
        // Bonjour tools can present the same DNS name with or without the root dot.
        .map(|s| s.trim().trim_end_matches('.').to_ascii_lowercase())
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
    let common_name = sans.first().map(String::as_str).unwrap_or("localhost");
    dn.push(DnType::CommonName, common_name);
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

#[cfg(target_os = "macos")]
mod macos {
    use std::os::fd::AsRawFd;

    use super::*;

    const IPPROTO_TCP: i32 = 6;
    const TCP_NOTSENT_LOWAT: i32 = 0x201;
    const UNSENT_BYTES: i32 = 32 * 1024;

    unsafe extern "C" {
        fn setsockopt(fd: i32, level: i32, name: i32, value: *const i32, len: u32) -> i32;
        #[cfg(test)]
        fn getsockopt(fd: i32, level: i32, name: i32, value: *mut i32, len: *mut u32) -> i32;
    }

    pub(super) fn limit_unsent(stream: &TcpStream) {
        // SAFETY: The socket and integer are live for the call. Darwin uses a 32-bit socklen_t.
        let status = unsafe {
            setsockopt(
                stream.as_raw_fd(),
                IPPROTO_TCP,
                TCP_NOTSENT_LOWAT,
                &UNSENT_BYTES,
                size_of::<i32>() as u32,
            )
        };
        if status != 0 {
            debug!(error = %io::Error::last_os_error(), "failed to set TCP_NOTSENT_LOWAT");
        }
    }

    #[tokio::test]
    async fn accepted_socket_limits_unsent_data_to_32_kib() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let _client = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (stream, _) = listener.accept().await.unwrap();
        LowLatencyTcpAcceptor::configure_stream(&stream).unwrap();
        let mut value = 0;
        let mut len = size_of::<i32>() as u32;
        // SAFETY: Both output pointers refer to live, writable integers of the indicated size.
        let status = unsafe {
            getsockopt(
                stream.as_raw_fd(),
                IPPROTO_TCP,
                TCP_NOTSENT_LOWAT,
                &mut value,
                &mut len,
            )
        };
        assert_eq!(status, 0, "{}", io::Error::last_os_error());
        assert_eq!(len as usize, size_of::<i32>());
        assert_eq!(value, 32 * 1024);
    }
}

/// Applies low-latency socket options to accepted sockets.
#[derive(Clone, Copy, Debug, Default)]
pub struct LowLatencyTcpAcceptor;

impl LowLatencyTcpAcceptor {
    pub fn configure_stream(stream: &TcpStream) -> io::Result<()> {
        stream.set_nodelay(true)?;
        #[cfg(target_os = "macos")]
        macos::limit_unsent(stream);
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

/// `TcpStream` wrapper that holds a connection concurrency permit until the stream is dropped.
#[derive(Debug)]
pub struct PermitTcpStream {
    inner: TcpStream,
    _permit: OwnedSemaphorePermit,
}

impl AsyncRead for PermitTcpStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl AsyncWrite for PermitTcpStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// Applies low-latency socket options and enforces a hard cap on concurrent TCP connections.
#[derive(Clone, Debug)]
pub struct BoundedLowLatencyTcpAcceptor {
    permits: Arc<Semaphore>,
    max_connections: usize,
}

impl BoundedLowLatencyTcpAcceptor {
    pub fn new(max_connections: usize) -> Self {
        Self {
            permits: Arc::new(Semaphore::new(max_connections)),
            max_connections,
        }
    }
}

impl<S> Accept<TcpStream, S> for BoundedLowLatencyTcpAcceptor {
    type Stream = PermitTcpStream;
    type Service = S;
    type Future = Ready<io::Result<(Self::Stream, Self::Service)>>;

    fn accept(&self, stream: TcpStream, service: S) -> Self::Future {
        let Ok(permit) = Arc::clone(&self.permits).try_acquire_owned() else {
            warn!(
                max_connections = self.max_connections,
                "rejected TCP connection: concurrent connection limit reached"
            );
            return std::future::ready(Err(io::Error::new(
                io::ErrorKind::ConnectionRefused,
                "maximum concurrent connections reached",
            )));
        };
        let res = LowLatencyTcpAcceptor::configure_stream(&stream).map(|()| {
            (
                PermitTcpStream {
                    inner: stream,
                    _permit: permit,
                },
                service,
            )
        });
        std::future::ready(res)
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

    #[test]
    fn bonjour_aliases_share_a_certificate_and_explicit_link_local_sans_are_honored() {
        let dir = temp_dir("bonjour");
        let mut sans = vec!["Studio.local.".into(), "192.168.1.20".into()];
        assert!(
            ensure_persisted_self_signed_cert(&dir, &sans)
                .unwrap()
                .regenerated
        );
        sans.reverse();
        sans.push("studio.local".into());
        assert!(
            !ensure_persisted_self_signed_cert(&dir, &sans)
                .unwrap()
                .regenerated
        );
        sans.push("169.254.1.20".into());
        assert!(
            ensure_persisted_self_signed_cert(&dir, &sans)
                .unwrap()
                .regenerated
        );
        assert_eq!(
            fs::read_to_string(dir.join(SANS_FILENAME)).unwrap(),
            "169.254.1.20\n192.168.1.20\nstudio.local\n"
        );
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

    #[tokio::test]
    async fn bounded_acceptor_caps_connections_and_releases_on_drop() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let acceptor = BoundedLowLatencyTcpAcceptor::new(2);

        let _c1 = TcpStream::connect(addr).await.unwrap();
        let (s1, _) = listener.accept().await.unwrap();
        let (p1, ()) = acceptor.accept(s1, ()).await.unwrap();

        let _c2 = TcpStream::connect(addr).await.unwrap();
        let (s2, _) = listener.accept().await.unwrap();
        let (p2, ()) = acceptor.accept(s2, ()).await.unwrap();

        // Third concurrent connection must be rejected while 2 permits are held.
        let _c3 = TcpStream::connect(addr).await.unwrap();
        let (s3, _) = listener.accept().await.unwrap();
        let err = acceptor.accept(s3, ()).await.unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::ConnectionRefused);

        // Dropping a stream releases its permit for a subsequent connection.
        drop(p1);
        let _c4 = TcpStream::connect(addr).await.unwrap();
        let (s4, _) = listener.accept().await.unwrap();
        let (_p4, ()) = acceptor.accept(s4, ()).await.unwrap();
        drop(p2);
    }

    #[test]
    fn generated_cert_uses_neutral_common_name() {
        let dir = temp_dir("neutral-cn");
        let sans = vec!["tunnel.example.com".to_owned(), "127.0.0.1".to_owned()];
        let paths = ensure_persisted_self_signed_cert(&dir, &sans).unwrap();
        let pem = fs::read_to_string(&paths.cert_path).unwrap();
        let b64: String = pem
            .lines()
            .filter(|line| !line.starts_with("-----"))
            .collect();
        let der = data_encoding::BASE64.decode(b64.as_bytes()).unwrap();
        assert!(
            !der.windows(b"Mirror Remote Desktop".len())
                .any(|w| w == b"Mirror Remote Desktop"),
            "certificate DER should not contain application fingerprint"
        );
        assert!(
            der.windows(b"tunnel.example.com".len())
                .any(|w| w == b"tunnel.example.com"),
            "certificate DER should contain primary SAN as CN"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
