use std::net::SocketAddr;
use std::path::PathBuf;

use clap::{ArgAction, Parser, ValueEnum};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::encode::VideoCodec;

/// Default target average bitrate (kbps) tuned for ~24 Mbps tunnels (native 2x HiDPI H.264).
pub const DEFAULT_BITRATE_KBPS: u32 = 9_000;
/// Default peak bitrate cap (kbps) leaving ~25-30% headroom on a 24 Mbps TCP tunnel.
pub const DEFAULT_MAX_BITRATE_KBPS: u32 = 17_000;
pub const DEFAULT_FPS: u32 = 60;
pub const MAX_FPS: u32 = 240;
/// Video ceiling for the default tunnel profile.
pub const MAX_VIDEO_KBPS: u32 = 24_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, ValueEnum)]
#[serde(rename_all = "kebab-case")]
pub enum ConnectionProfile {
    #[default]
    Tunnel,
    WifiLan,
    WiredLan,
    Direct,
}

impl ConnectionProfile {
    pub const fn to_wire(self) -> u8 {
        match self {
            Self::Tunnel => 0,
            Self::WifiLan => 1,
            Self::WiredLan => 2,
            Self::Direct => 3,
        }
    }

    pub const fn from_wire(value: u8) -> Option<Self> {
        match value {
            0 => Some(Self::Tunnel),
            1 => Some(Self::WifiLan),
            2 => Some(Self::WiredLan),
            3 => Some(Self::Direct),
            _ => None,
        }
    }

    pub const fn max_allowed_frame_qp(self) -> Option<i32> {
        match self {
            Self::Tunnel | Self::WifiLan => None,
            Self::WiredLan => Some(36),
            Self::Direct => Some(32),
        }
    }

    pub const fn max_video_kbps(self) -> u32 {
        match self {
            Self::Tunnel => MAX_VIDEO_KBPS,
            Self::WifiLan => 70_000,
            Self::WiredLan => 150_000,
            Self::Direct => 250_000,
        }
    }

    pub const fn writer_budget_kbps(self) -> u32 {
        match self {
            Self::Tunnel => 23_000,
            Self::WifiLan => 75_000,
            Self::WiredLan => 160_000,
            Self::Direct => 270_000,
        }
    }
}

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("--no-tls is only permitted when binding to a loopback address (got {0})")]
    InsecureNonLoopbackNoTls(SocketAddr),
    #[error(
        "a non-empty --password (or MIRROR_PASSWORD) is required when binding to a non-loopback address ({0})"
    )]
    MissingPassword(SocketAddr),
    #[error("fps must be in 1..={MAX_FPS}")]
    InvalidFps,
    #[error("set both RTC UDP ports with 1 <= min <= max <= 65535, or leave both unset")]
    InvalidRtcPorts,
    #[error("rtc_timeout_ms must be in 1..=60000")]
    InvalidRtcTimeout,
    #[error("bitrate_kbps must be greater than 0")]
    InvalidBitrate,
    #[error("max_bitrate_kbps must not exceed {ceiling} kbps for {profile:?}")]
    AboveLinkBudget {
        profile: ConnectionProfile,
        ceiling: u32,
    },
    #[error("max_bitrate_kbps ({max}) must be greater than or equal to bitrate_kbps ({avg})")]
    InvalidBitrateRange { avg: u32, max: u32 },
    #[error(
        "MIRROR_TOTP_SECRET must be valid Base32 encoding at least 10 bytes (80 bits) of secret material"
    )]
    InvalidTotpSecret,
}

/// Decodes a Base32-encoded TOTP secret (ignoring spaces, hyphens, case, and optional padding).
pub fn decode_totp_secret(raw: &str) -> Option<Vec<u8>> {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_ascii_whitespace() && *c != '-')
        .map(|c| c.to_ascii_uppercase())
        .collect();
    let unpadded = cleaned.trim_end_matches('=');
    if unpadded.is_empty() {
        return None;
    }
    let decoded = data_encoding::BASE32_NOPAD
        .decode(unpadded.as_bytes())
        .ok()?;
    if decoded.len() < 10 {
        return None;
    }
    Some(decoded)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QualityPreset {
    Low,
    Medium,
    High,
}

impl QualityPreset {
    pub fn bitrates_kbps(self) -> (u32, u32) {
        self.bitrates_for_codec(VideoCodec::H264)
    }

    pub fn bitrates_for_codec(self, codec: VideoCodec) -> (u32, u32) {
        self.bitrates_for_profile_and_codec(ConnectionProfile::Tunnel, codec)
    }

    pub fn bitrates_for_profile_and_codec(
        self,
        profile: ConnectionProfile,
        codec: VideoCodec,
    ) -> (u32, u32) {
        use ConnectionProfile::*;
        let presets = match (profile, codec) {
            (Tunnel, VideoCodec::Hevc420) => [(2_500, 5_000), (5_000, 10_000), (9_000, 15_000)],
            (Tunnel, VideoCodec::HevcMain10) => [(3_000, 6_000), (6_000, 12_000), (10_000, 17_000)],
            (Tunnel, VideoCodec::Hevc444 | VideoCodec::Hevc444EightBit) => {
                [(4_000, 8_000), (9_000, 17_000), (14_000, 20_000)]
            }
            (Tunnel, _) => [(4_000, 8_000), (9_000, 17_000), (14_000, 20_000)],
            (WifiLan, VideoCodec::Hevc420) => [(8_000, 14_000), (16_000, 28_000), (26_000, 45_000)],
            (WifiLan, VideoCodec::HevcMain10) => {
                [(9_000, 16_000), (18_000, 32_000), (30_000, 50_000)]
            }
            (WifiLan, VideoCodec::Hevc444 | VideoCodec::Hevc444EightBit) => {
                [(14_000, 24_000), (26_000, 45_000), (40_000, 65_000)]
            }
            (WifiLan, _) => [(12_000, 20_000), (22_000, 38_000), (36_000, 60_000)],
            (WiredLan, VideoCodec::Hevc420) => {
                [(18_000, 32_000), (35_000, 60_000), (60_000, 100_000)]
            }
            (WiredLan, VideoCodec::HevcMain10) => {
                [(20_000, 36_000), (40_000, 70_000), (70_000, 110_000)]
            }
            (WiredLan, VideoCodec::Hevc444 | VideoCodec::Hevc444EightBit) => {
                [(30_000, 50_000), (60_000, 100_000), (100_000, 150_000)]
            }
            (WiredLan, _) => [(25_000, 45_000), (50_000, 85_000), (85_000, 130_000)],
            (Direct, VideoCodec::Hevc420) => {
                [(30_000, 50_000), (55_000, 95_000), (95_000, 160_000)]
            }
            (Direct, VideoCodec::HevcMain10) => {
                [(35_000, 60_000), (65_000, 105_000), (105_000, 175_000)]
            }
            (Direct, VideoCodec::Hevc444 | VideoCodec::Hevc444EightBit) => {
                [(50_000, 80_000), (95_000, 160_000), (160_000, 250_000)]
            }
            (Direct, _) => [(40_000, 70_000), (80_000, 130_000), (130_000, 210_000)],
        };
        presets[self.to_wire() as usize]
    }

    pub fn to_wire(self) -> u8 {
        match self {
            Self::Low => 0,
            Self::Medium => 1,
            Self::High => 2,
        }
    }

    pub fn from_wire(value: u8) -> Option<Self> {
        match value {
            0 => Some(Self::Low),
            1 => Some(Self::Medium),
            2 => Some(Self::High),
            _ => None,
        }
    }
}

/// Resolution scale factor relative to the display's native capture resolution.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub enum ResolutionScale {
    #[default]
    Native100,
    Scale75,
    Scale50,
}

impl ResolutionScale {
    pub fn percent(self) -> u8 {
        match self {
            Self::Native100 => 100,
            Self::Scale75 => 75,
            Self::Scale50 => 50,
        }
    }

    pub fn from_wire(value: u8) -> Option<Self> {
        match value {
            100 => Some(Self::Native100),
            75 => Some(Self::Scale75),
            50 => Some(Self::Scale50),
            _ => None,
        }
    }

    /// Scales a dimension and rounds down to an even integer `>= 2` for YUV video encoders.
    pub fn scale_even(self, dim: u32) -> u32 {
        let scaled = (u64::from(dim) * u64::from(self.percent()) / 100) as u32;
        (scaled & !1).max(2)
    }
}

/// Luma/chroma range preference for ScreenCaptureKit capture formats.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, ValueEnum)]
#[serde(rename_all = "lowercase")]
pub enum ColorRange {
    /// Full-range YCbCr (`0..255` / `0..1023`) to preserve desktop shadow detail.
    #[default]
    Full,
    /// Video-range (limited) YCbCr (`16..235` / `64..940`) for compatibility fallback.
    Video,
}

#[derive(Debug, Clone, Parser)]
#[command(
    name = "mirror",
    version,
    about = "Apple Silicon macOS remote desktop server"
)]
pub struct Config {
    /// Listen address for HTTPS/WSS (or loopback HTTP/WS when --no-tls is enabled)
    #[arg(long, env = "MIRROR_BIND", default_value = "0.0.0.0:8443")]
    pub bind: SocketAddr,

    /// Authentication password or high-entropy token
    #[arg(long, env = "MIRROR_PASSWORD", default_value = "")]
    pub password: String,

    /// Optional Base32-encoded RFC 6238 TOTP secret for 6-digit MFA codes
    #[arg(long, env = "MIRROR_TOTP_SECRET")]
    pub totp_secret: Option<String>,

    /// Emit a local macOS notification on login, session connect, or session preemption
    #[arg(long, env = "MIRROR_NOTIFY_ON_LOGIN", default_value_t = true, action = ArgAction::Set)]
    pub notify_on_login: bool,

    /// Allow authenticated viewers to negotiate direct host-only WebRTC.
    #[arg(long, env = "MIRROR_WEBRTC_ENABLED", default_value_t = true, action = ArgAction::Set)]
    pub webrtc_enabled: bool,

    /// First UDP port for WebRTC (inclusive). Leave both ports unset for ephemeral ports.
    #[arg(long, env = "MIRROR_RTC_UDP_PORT_MIN")]
    pub rtc_udp_port_min: Option<u16>,

    /// Last UDP port for WebRTC (inclusive).
    #[arg(long, env = "MIRROR_RTC_UDP_PORT_MAX")]
    pub rtc_udp_port_max: Option<u16>,

    /// Deadline for receiving the offer and opening both data channels, in milliseconds.
    #[arg(long, env = "MIRROR_RTC_TIMEOUT_MS", default_value_t = 5000)]
    pub rtc_timeout_ms: u64,

    /// Connection pacing, preset and recovery policy
    #[arg(long, env = "MIRROR_PROFILE", value_enum, default_value_t = ConnectionProfile::Tunnel)]
    pub profile: ConnectionProfile,

    /// Target capture/encode frame rate (1 to 240)
    #[arg(long, env = "MIRROR_FPS", default_value_t = DEFAULT_FPS)]
    pub fps: u32,

    /// Average H.264 target bitrate in kbps (default 9000 for 24 Mbps tunnels)
    #[arg(long, env = "MIRROR_BITRATE_KBPS", default_value_t = DEFAULT_BITRATE_KBPS)]
    pub bitrate_kbps: u32,

    /// Peak bitrate cap (VideoToolbox DataRateLimits) in kbps (default 17000)
    #[arg(long, env = "MIRROR_MAX_BITRATE_KBPS", default_value_t = DEFAULT_MAX_BITRATE_KBPS)]
    pub max_bitrate_kbps: u32,

    /// Capture main display at native 2x HiDPI pixel resolution (pass `--hidpi false` to disable)
    #[arg(long, env = "MIRROR_HIDPI", default_value_t = true, action = ArgAction::Set)]
    pub hidpi: bool,

    /// Preferred YCbCr color range for capture (`full` or `video`)
    #[arg(long, env = "MIRROR_COLOR_RANGE", value_enum, default_value_t = ColorRange::Full)]
    pub color_range: ColorRange,

    /// Comma-separated Subject Alternative Names for persisted self-signed TLS cert
    #[arg(
        long,
        env = "MIRROR_TLS_SANS",
        value_delimiter = ',',
        default_value = "localhost,127.0.0.1"
    )]
    pub tls_sans: Vec<String>,

    /// Directory for persisted self-signed TLS certificate and key (defaults to ~/.config/mirror)
    #[arg(long, env = "MIRROR_DATA_DIR")]
    pub data_dir: Option<PathBuf>,

    /// Directory for persistent runtime state such as login attempt logs (defaults to $XDG_STATE_HOME/mirror or ~/.local/state/mirror)
    #[arg(long, env = "MIRROR_STATE_DIR")]
    pub state_dir: Option<PathBuf>,

    /// Disable TLS (only allowed when binding to loopback, e.g. behind Tailscale Serve / Vite proxy)
    #[arg(long, env = "MIRROR_NO_TLS", default_value_t = false)]
    pub no_tls: bool,

    /// Trust X-Forwarded-For from loopback reverse proxies when resolving login client IPs
    #[arg(long, env = "MIRROR_TRUST_PROXY", default_value_t = false)]
    pub trust_proxy: bool,

    /// Use an in-memory synthetic frame source and recording input sink (no macOS TCC required)
    #[arg(long, env = "MIRROR_SYNTHETIC", default_value_t = false)]
    pub synthetic: bool,
}

impl Config {
    pub fn validate(&self) -> Result<(), ConfigError> {
        if self.no_tls && !self.bind.ip().is_loopback() {
            return Err(ConfigError::InsecureNonLoopbackNoTls(self.bind));
        }
        if !self.bind.ip().is_loopback() && self.password.trim().is_empty() {
            return Err(ConfigError::MissingPassword(self.bind));
        }
        if !(1..=MAX_FPS).contains(&self.fps) {
            return Err(ConfigError::InvalidFps);
        }
        match (self.rtc_udp_port_min, self.rtc_udp_port_max) {
            (None, None) => {}
            (Some(min), Some(max)) if min != 0 && min <= max => {}
            _ => return Err(ConfigError::InvalidRtcPorts),
        }
        if !(1..=60_000).contains(&self.rtc_timeout_ms) {
            return Err(ConfigError::InvalidRtcTimeout);
        }
        if self.bitrate_kbps == 0 {
            return Err(ConfigError::InvalidBitrate);
        }
        let ceiling = self.profile.max_video_kbps();
        if self.max_bitrate_kbps > ceiling {
            return Err(ConfigError::AboveLinkBudget {
                profile: self.profile,
                ceiling,
            });
        }
        if self.max_bitrate_kbps < self.bitrate_kbps {
            return Err(ConfigError::InvalidBitrateRange {
                avg: self.bitrate_kbps,
                max: self.max_bitrate_kbps,
            });
        }
        if let Some(raw) = &self.totp_secret
            && !raw.trim().is_empty()
            && decode_totp_secret(raw).is_none()
        {
            return Err(ConfigError::InvalidTotpSecret);
        }
        Ok(())
    }

    pub fn resolved_data_dir(&self) -> PathBuf {
        if let Some(dir) = &self.data_dir {
            return dir.clone();
        }
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join(".config").join("mirror");
        }
        PathBuf::from(".")
    }

    /// Resolves the XDG state directory (`$XDG_STATE_HOME/mirror`, falling back to
    /// `$HOME/.local/state/mirror`) unless explicitly overridden by `--state-dir`.
    pub fn resolved_state_dir(&self) -> PathBuf {
        resolve_state_dir_with(
            self.state_dir.as_deref(),
            std::env::var("XDG_STATE_HOME").ok().as_deref(),
            std::env::var("HOME").ok().as_deref(),
        )
    }
}

fn resolve_state_dir_with(
    override_dir: Option<&std::path::Path>,
    xdg_state_home: Option<&str>,
    home: Option<&str>,
) -> PathBuf {
    if let Some(dir) = override_dir {
        return dir.to_path_buf();
    }
    // Per the XDG Base Directory Specification, relative XDG_STATE_HOME values must be ignored.
    if let Some(xdg) = xdg_state_home.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = PathBuf::from(xdg);
        if candidate.is_absolute() {
            return candidate.join("mirror");
        }
    }
    if let Some(home_dir) = home.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(home_dir)
            .join(".local")
            .join("state")
            .join("mirror");
    }
    PathBuf::from(".")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_config() -> Config {
        Config {
            bind: "127.0.0.1:8443".parse().unwrap(),
            password: String::new(),
            totp_secret: None,
            notify_on_login: false,
            webrtc_enabled: true,
            rtc_udp_port_min: None,
            rtc_udp_port_max: None,
            rtc_timeout_ms: 5000,
            profile: ConnectionProfile::Tunnel,
            fps: DEFAULT_FPS,
            bitrate_kbps: DEFAULT_BITRATE_KBPS,
            max_bitrate_kbps: DEFAULT_MAX_BITRATE_KBPS,
            hidpi: true,
            color_range: ColorRange::Full,
            tls_sans: vec!["localhost".into()],
            data_dir: None,
            state_dir: None,
            no_tls: true,
            trust_proxy: false,
            synthetic: false,
        }
    }

    #[test]
    fn rejects_no_tls_on_non_loopback() {
        let mut cfg = test_config();
        cfg.bind = "0.0.0.0:8443".parse().unwrap();
        cfg.password = "secret".into();
        assert!(matches!(
            cfg.validate(),
            Err(ConfigError::InsecureNonLoopbackNoTls(_))
        ));
    }

    #[test]
    fn rejects_empty_password_on_non_loopback() {
        let mut cfg = test_config();
        cfg.bind = "0.0.0.0:8443".parse().unwrap();
        cfg.no_tls = false;
        cfg.password = "   ".into();
        assert!(matches!(
            cfg.validate(),
            Err(ConfigError::MissingPassword(_))
        ));
    }

    #[test]
    fn allows_no_tls_on_loopback() {
        assert!(test_config().validate().is_ok());
    }

    #[test]
    fn rejects_zero_fps_and_invalid_bitrates() {
        let mut capped = Config {
            max_bitrate_kbps: 24_001,
            ..test_config()
        };
        assert!(matches!(
            capped.validate(),
            Err(ConfigError::AboveLinkBudget {
                ceiling: 24_000,
                ..
            })
        ));
        capped.max_bitrate_kbps = 24_000;
        assert!(capped.validate().is_ok());
        let mut cfg = test_config();
        cfg.fps = 0;
        assert!(matches!(cfg.validate(), Err(ConfigError::InvalidFps)));

        let mut cfg = test_config();
        cfg.bitrate_kbps = 0;
        assert!(matches!(cfg.validate(), Err(ConfigError::InvalidBitrate)));

        let mut cfg = test_config();
        cfg.max_bitrate_kbps = cfg.bitrate_kbps - 1;
        assert!(matches!(
            cfg.validate(),
            Err(ConfigError::InvalidBitrateRange { .. })
        ));
    }

    #[test]
    fn profiles_validate_budgets_and_match_browser_presets() {
        let ui: serde_json::Value =
            serde_json::from_str(include_str!("../web/src/ui/videoPresets.json")).unwrap();
        assert_eq!(
            Config::try_parse_from(["mirror"]).unwrap().profile,
            ConnectionProfile::Tunnel
        );
        for (id, (name, ceiling, budget, qp)) in [
            ("tunnel", 24_000, 23_000, None),
            ("wifi-lan", 70_000, 75_000, None),
            ("wired-lan", 150_000, 160_000, Some(36)),
            ("direct", 250_000, 270_000, Some(32)),
        ]
        .into_iter()
        .enumerate()
        {
            let profile = Config::try_parse_from(["mirror", "--profile", name])
                .unwrap()
                .profile;
            assert_eq!(ConnectionProfile::from_wire(id as u8), Some(profile));
            assert_eq!(profile.to_wire(), id as u8);
            assert_eq!(serde_json::to_value(profile).unwrap(), name);
            assert_eq!(profile.writer_budget_kbps(), budget);
            assert_eq!(profile.max_allowed_frame_qp(), qp);
            let mut cfg = Config {
                profile,
                fps: 240,
                max_bitrate_kbps: ceiling,
                ..test_config()
            };
            cfg.validate().unwrap();
            cfg.fps = 241;
            assert!(matches!(cfg.validate(), Err(ConfigError::InvalidFps)));
            cfg.fps = 1;
            cfg.max_bitrate_kbps += 1;
            assert!(
                cfg.validate()
                    .unwrap_err()
                    .to_string()
                    .contains(&ceiling.to_string())
            );
            for preset in [
                QualityPreset::Low,
                QualityPreset::Medium,
                QualityPreset::High,
            ] {
                let label = serde_json::to_value(preset).unwrap();
                for (codec, key) in [
                    (VideoCodec::H264, "h264_hevc_422"),
                    (VideoCodec::Hevc422, "h264_hevc_422"),
                    (VideoCodec::Hevc420, "hevc_420"),
                    (VideoCodec::HevcMain10, "hevc_main10"),
                    (VideoCodec::Hevc444, "hevc_444"),
                    (VideoCodec::Hevc444EightBit, "hevc_444"),
                ] {
                    let rates = preset.bitrates_for_profile_and_codec(profile, codec);
                    assert!(rates.0 <= rates.1 && rates.1 <= ceiling);
                    assert_eq!(
                        ui[name][key][label.as_str().unwrap()],
                        serde_json::json!(rates)
                    );
                }
            }
        }
    }

    #[test]
    fn validates_rtc_deadline_and_paired_inclusive_ports() {
        let defaults = Config::try_parse_from(["mirror"]).unwrap();
        assert!(defaults.webrtc_enabled);
        assert_eq!(defaults.rtc_timeout_ms, 5000);
        assert_eq!(
            (defaults.rtc_udp_port_min, defaults.rtc_udp_port_max),
            (None, None)
        );
        let mut cfg = Config::try_parse_from([
            "mirror",
            "--bind",
            "127.0.0.1:8443",
            "--webrtc-enabled",
            "false",
            "--rtc-udp-port-min",
            "45000",
            "--rtc-udp-port-max",
            "45000",
            "--rtc-timeout-ms",
            "1500",
        ])
        .unwrap();
        assert!(!cfg.webrtc_enabled);
        assert_eq!(cfg.rtc_timeout_ms, 1500);
        cfg.validate().unwrap();
        for (min, max) in [
            (Some(0), Some(1)),
            (Some(2), Some(1)),
            (None, Some(1)),
            (Some(1), None),
        ] {
            cfg.rtc_udp_port_min = min;
            cfg.rtc_udp_port_max = max;
            assert!(matches!(cfg.validate(), Err(ConfigError::InvalidRtcPorts)));
        }
        for rtc_timeout_ms in [0, 60_001, u64::MAX] {
            let invalid = Config {
                rtc_timeout_ms,
                ..test_config()
            };
            assert!(matches!(
                invalid.validate(),
                Err(ConfigError::InvalidRtcTimeout)
            ));
        }
    }

    #[test]
    fn cli_allows_disabling_hidpi() {
        let cfg = Config::try_parse_from(["mirror", "--hidpi", "false"]).unwrap();
        assert!(!cfg.hidpi);

        let cfg = Config::try_parse_from(["mirror"]).unwrap();
        assert!(cfg.hidpi);
    }

    #[test]
    fn cli_parses_color_range() {
        let default_cfg = Config::try_parse_from(["mirror"]).unwrap();
        assert_eq!(default_cfg.color_range, ColorRange::Full);

        let full_cfg = Config::try_parse_from(["mirror", "--color-range", "full"]).unwrap();
        assert_eq!(full_cfg.color_range, ColorRange::Full);

        let video_cfg = Config::try_parse_from(["mirror", "--color-range", "video"]).unwrap();
        assert_eq!(video_cfg.color_range, ColorRange::Video);
    }

    #[test]
    fn quality_preset_bitrates_vary_by_codec() {
        assert_eq!(
            QualityPreset::Low.bitrates_for_codec(VideoCodec::Hevc420),
            (2_500, 5_000)
        );
        assert_eq!(
            QualityPreset::Medium.bitrates_for_codec(VideoCodec::Hevc420),
            (5_000, 10_000)
        );
        assert_eq!(
            QualityPreset::High.bitrates_for_codec(VideoCodec::Hevc420),
            (9_000, 15_000)
        );

        assert_eq!(
            QualityPreset::Low.bitrates_for_codec(VideoCodec::H264),
            (4_000, 8_000)
        );
        assert_eq!(
            QualityPreset::Medium.bitrates_for_codec(VideoCodec::H264),
            (9_000, 17_000)
        );
        assert_eq!(
            QualityPreset::High.bitrates_for_codec(VideoCodec::H264),
            (14_000, 20_000)
        );

        assert_eq!(
            QualityPreset::Medium.bitrates_for_codec(VideoCodec::Hevc422),
            (9_000, 17_000)
        );
        assert_eq!(QualityPreset::Medium.bitrates_kbps(), (9_000, 17_000));
    }

    #[test]
    fn validates_optional_totp_secret() {
        let mut cfg = test_config();
        cfg.totp_secret = Some("not-valid-base32!!!".into());
        assert!(matches!(cfg.validate(), Err(ConfigError::InvalidTotpSecret)));

        // Too short (< 10 bytes decoded).
        cfg.totp_secret = Some("MZXW6YTBOI".into());
        assert!(matches!(cfg.validate(), Err(ConfigError::InvalidTotpSecret)));

        // Valid 20-byte RFC 6238 secret with spaces/lowercase.
        cfg.totp_secret = Some("gezd gnbs gy3t qojq gezd gnbs gy3t qojq".into());
        assert!(cfg.validate().is_ok());
    }

    #[test]
    fn resolves_xdg_state_dir_with_fallback_and_override() {
        let override_path = PathBuf::from("/tmp/custom-mirror-state");
        assert_eq!(
            resolve_state_dir_with(
                Some(&override_path),
                Some("/var/state"),
                Some("/Users/alice")
            ),
            override_path
        );
        assert_eq!(
            resolve_state_dir_with(None, Some("/var/state"), Some("/Users/alice")),
            PathBuf::from("/var/state/mirror")
        );
        // Relative XDG_STATE_HOME must be ignored per XDG Base Directory Specification.
        assert_eq!(
            resolve_state_dir_with(None, Some("relative/state"), Some("/Users/alice")),
            PathBuf::from("/Users/alice/.local/state/mirror")
        );
        assert_eq!(
            resolve_state_dir_with(None, None, Some("/Users/alice")),
            PathBuf::from("/Users/alice/.local/state/mirror")
        );
        assert_eq!(resolve_state_dir_with(None, None, None), PathBuf::from("."));
    }
}
