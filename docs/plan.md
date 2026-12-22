# Mirror — Project Goals & Technical Plan

## 1. Vision
**Mirror** is a lightweight, single-binary Rust remote desktop server for **Apple Silicon macOS** that streams the desktop directly to **desktop Chrome / Edge** with low latency and crisp text clarity.

It is purpose-built for **coding and office workflows** in restricted remote environments where only a web browser is available and public access runs over a **single-port TCP tunnel** (e.g., SakuraFrp at ~24 Mbps, reverse proxy, or Tailscale).

## 2. Core Principles
- **macOS-native, zero bloat**: Call Apple's native frameworks (`ScreenCaptureKit`, `VideoToolbox`, `CoreGraphics`) directly via Rust FFI—no FFmpeg, no Qt, no external runtime dependencies.
- **Text-first clarity**: Optimize for sharp native-resolution rendering (native 2x HiDPI 4:2:0 @ 60 fps baseline tuned for ~24 Mbps tunnels, negotiated HEVC / 4:2:2 10-bit upgrade, plus static-frame quality convergence) and reliable keyboard/mouse control over game-streaming extras.
- **Tunnel-friendly by default**: Serve the static web UI, auth, control messages, and video stream over a **single HTTPS/WSS port**, engineered to avoid TCP/tunnel bufferbloat.
- **Clean boundaries**: Isolate capture, encoding, input, and transport behind small Rust traits so WebRTC (`str0m`) or audio (Opus) can be added later without rewriting the core pipeline.

## 3. Explicit Non-Goals (v1)
- Windows or Linux host support
- GameStream / Sunshine / Moonlight protocol compatibility
- Virtual gamepad, steering wheel, or WebHID passthrough
- Safari / Firefox / mobile browser workarounds
- System audio streaming (deferred to Phase 2)
- Virtual display / clamshell headless hacks (assumes an active, unlocked single main display—an Aqua `LaunchAgent` cannot capture or unlock the macOS lock screen / FileVault loginwindow; prefer macOS display sleep over physically powering off an external monitor so EDID stays connected and `IOPMAssertion` can wake it)
- Multi-user session sharing or custom DNS/rendezvous infrastructure (single active session; new authenticated clients preempt stale sessions)

## 4. Locked Technical Decisions (v1)

| Area | Decision | Rationale |
| :--- | :--- | :--- |
| **Target Client** | Desktop Chrome / Edge | Full `WebCodecs` (`VideoDecoder`), `Keyboard Lock` (in fullscreen), and `Clipboard API` support without cross-browser hacks. |
| **Capture** | Native `ScreenCaptureKit` (Rust FFI) + `IOPMAssertion` | Lowest-latency zero-copy `CVPixelBuffer` capture on Apple Silicon. Phase 1 targets the main display (`CGMainDisplayID()`) at native 2x HiDPI. Power assertions wake the display on connect and prevent display sleep during active sessions; a short debounce triggers a high-quality refresh after motion stops so scrolled text does not stay blurry. |
| **Encoding** | Native `VideoToolbox` (`VTCompressionSession`) | Hardware H.264 (Phase 1) & capability-negotiated HEVC / HEVC 4:2:2 10-bit (Phase 2) via client `VideoDecoder.isConfigSupported()` probing, with native 2x HiDPI 4:2:0 as the universal high-clarity baseline. Tuned for a **~24 Mbps tunnel**: default **9 Mbps** average bitrate (8–10 Mbps) and **17 Mbps** peak `DataRateLimits` (16–18 Mbps) leaving ~25–30% headroom, with UI Low/Medium/High presets. Real-time mode, B-frames disabled, on-demand IDR, zero external dylibs; allows software fallback in virtualized CI tests. |
| **Transport** | Single-port HTTPS + Binary WSS (`Transport` trait) | Works out of the box over a single SakuraFrp TCP tunnel; avoids ICE/STUN/TURN/UDP issues in v1 while keeping WebRTC (`str0m`) pluggable. Uses `TCP_NODELAY`, bounded socket buffers, client decode-ACK timestamps, heartbeat timeouts, and strict drop-until-IDR congestion control. |
| **TLS & Auth** | Persisted self-signed TLS (`rcgen` + `rustls`) + password/token auth (+ loopback `--no-tls`) | Auto-generated cert/key persisted to disk with configurable SANs (LAN IP, `localhost`, tunnel domain) to satisfy HTTPS Secure Context without repeated browser warnings. Optional `--no-tls` restricted to `127.0.0.1` supports Tailscale Serve / local reverse proxies. Enforces strong password/high-entropy token for public tunnels, rate limiting, and WebSocket `Origin` validation. |
| **Input** | `CoreGraphics` (`CGEvent`) | Native mouse move/click/scroll and keyboard injection on macOS. Uses normalized `[0.0, 1.0]` coordinates mapped to target `CGDisplayBounds` (HiDPI & negative multi-monitor safe), modifier auto-release on blur/disconnect, and `compositionend` Unicode injection for IME compatibility. |
| **Host Operation** | Local dev via `cargo run`; deployed as signed windowless `Mirror.app` + user `LaunchAgent` | No native macOS GUI or menu-bar app (`LSUIElement = true`); all runtime tuning happens in the browser UI. During local development, `cargo run` inherits Terminal/IDE TCC permissions directly without re-signing every build. For `LaunchAgent` deployment (reading config from `~/.config/mirror/.env`), `just package` / `just install-agent` builds and signs a windowless `Mirror.app` bundle with a fixed `CFBundleIdentifier` so macOS 14/15 TCC permissions persist reliably. |
| **Frontend UI** | React 19 + TypeScript + Tailwind CSS v4 + Zustand + Radix UI (Vite, embedded via `rust-embed`) | Fast, clean UI development for auth/HUD/settings (centered on 1-click fullscreen for `Keyboard Lock`), while keeping the 60 fps media/input hot path in a framework-free TypeScript engine (`web/src/engine/`) with strict `VideoFrame.close()` lifecycle management. |

## 5. Target Architecture

```text
[Apple Silicon macOS Host — single Rust binary (dev: cargo run; deploy: windowless Mirror.app)]
  ├── capture/   : CaptureSource trait (v1: main display ScreenCaptureKit -> CVPixelBuffer @ 60 fps + IOPMAssertion)
  ├── encode/    : VideoToolbox VTCompressionSession -> Annex-B / AVCC NALUs (H.264 9/17 Mbps default; negotiated HEVC)
  ├── input/     : InputInjector trait (v1: CoreGraphics CGEvent, normalized coords, IME) + Clipboard
  ├── transport/ : Transport trait (v1: Binary WSS w/ TCP_NODELAY, decode-ACK, drop-until-IDR; v3: str0m WebRTC)
  └── server/    : Axum + rustls (persisted TLS / loopback --no-tls, auth, Origin check, session preemption, UI)
                          │
                    Single HTTPS/WSS port
                   (LAN / SakuraFrp ~24 Mbps TCP)
                          │
[Desktop Chrome / Edge Client]
  ├── engine/    : Framework-free hot path (Binary WSS, codec probe, WebCodecs VideoDecoder + close(), <canvas>, raw input)
  └── ui/        : React 19 + Tailwind v4 + Zustand + Radix UI (login, fullscreen HUD, settings)
```

## 6. Proposed Crate Stack & Repo Layout

### Key Rust Crates
- **Async & HTTP/WS**: `tokio`, `axum` (with `ws`), `axum-server` (`tls-rustls`), `rcgen`, `rust-embed`
- **macOS Native FFI (unified `objc2` ecosystem)**: `objc2`, `objc2-foundation`, `objc2-screen-capture-kit`, `objc2-core-foundation`, `objc2-core-graphics`, `objc2-core-media`, `objc2-core-video`, `objc2-video-toolbox`, `objc2-io-kit` (for `IOPMAssertion`), `objc2-app-kit` (`NSPasteboard`), `objc2-audio-toolbox` & `objc2-core-audio-types` (native Opus audio)—avoids mixing incompatible legacy Servo `core-*` crates and reduces manual `CFRetain`/`CFRelease` boilerplate
- **CLI, Auth & Config**: `clap`, `dotenvy`, `serde`, `argon2` (or HMAC token for session cookie), `tracing`

### Repository Layout
```text
mirror/
├── .github/workflows/ci.yml
├── Cargo.toml
├── justfile
├── .gitignore
├── docs/
│   └── plan.md
├── scripts/
│   └── mirror-dev.py # uv-managed dev, deploy, LaunchAgent, and SakuraFrp ops CLI
├── src/
│   ├── lib.rs
│   ├── main.rs
│   ├── config.rs
│   ├── audio/        # AudioEncoder trait + native AudioToolbox Opus encoder
│   ├── capture/      # CaptureSource trait + ScreenCaptureKit / IOPMAssertion / SyntheticFrameSource
│   ├── clipboard/    # ClipboardProvider trait + macOS NSPasteboard / InMemoryClipboard
│   ├── encode/       # VideoToolbox VTCompressionSession wrapper (H.264 / HEVC / HEVC 4:2:2 10-bit)
│   ├── input/        # InputInjector trait + CGEvent (normalized coords, IME) / RecordingInputSink
│   ├── protocol.rs   # Binary WSS wire format (video + audio + decode-ACK + input + control)
│   ├── transport/    # Transport trait + WSS pipeline (drop-until-IDR, AIMD ABR, heartbeat)
│   └── server/       # Axum router, persisted TLS cert gen, auth, Origin check, single-session manager
├── tests/
│   ├── e2e_stream.rs # Synthetic WSS pipeline & Phase 2 negotiation integration tests
│   └── host_smoke.rs # Local macOS TCC hardware capture/encode & IOPMAssertion smoke tests
└── web/              # Vite + React 19 + TS + Tailwind v4 + Zustand + Radix UI
    ├── e2e/          # Playwright Chrome WebCodecs + input round-trip browser E2E tests
    └── src/
        ├── engine/   # Hot path: WSS client, codec probing, WebCodecs video/audio decoder, canvas, input/IME
        ├── store/    # Zustand state (connection status, presets, codec/display/audio, throttled stats)
        └── ui/       # Login, fullscreen floating toolbar, settings dialogs (Radix UI)
```

## 7. Build, Code Signing & Automated Testing

### Build, Local Dev & Deployment Code Signing
- **Local development (`cargo run` + Vite)**: Run the Rust backend directly with `cargo run` (inheriting the host Terminal/IDE's **Screen Recording** and **Accessibility** permissions without re-signing on every rebuild) alongside the Vite dev server (`npm --prefix web run dev`) proxied to the Rust backend.
- **Unified release build & deployment packaging (`justfile`)**: `just build` compiles `web/` (`npm --prefix web run build` -> `web/dist/`) then compiles Rust (`cargo build --release`) with `rust-embed` bundling static assets into the single binary. For `LaunchAgent` deployment, `just package` / `just install-agent` assembles the minimal windowless `build/Mirror.app` bundle (`Info.plist` with `LSUIElement = true` and stable `CFBundleIdentifier`) and signs it (`codesign -s "Mirror Dev" -f --deep build/Mirror.app`) using a one-time self-signed certificate in Keychain so macOS **Screen Recording** and **Accessibility** TCC permissions persist reliably across updates.
- **CI**: GitHub Actions on `macos-15` (Apple Silicon) with Rust + Node.js + system Chrome (`channel: 'chrome'` for Playwright).

### 3-Tier Testing Strategy
Hardware/TCC-dependent modules are abstracted behind `CaptureSource` and `InputInjector` traits so the entire pipeline is testable without screen-recording permissions in headless CI:

1. **Tier 1 — Pure Logic Unit Tests (`cargo test`, every commit / CI)**
   - `protocol`: binary framing encode/decode and malformed-packet fuzzing (`proptest`)
   - `transport`: drop-until-IDR congestion state machine (once any P-frame is dropped, drop all subsequent non-keyframes until a new IDR arrives) and heartbeat timeout handling
   - `server`: password/token auth, session cookies, rate limiting, `Origin` validation, single-session preemption, and WS upgrade via `tower::ServiceExt::oneshot`
   - `input`: browser `KeyboardEvent.code` -> macOS `CGKeyCode`, modifier remapping, release-all-modifiers on disconnect/blur, and `[0.0, 1.0]` -> `CGDisplayBounds` coordinate mapping
2. **Tier 2 — Encoder & Browser E2E Integration Tests (Local & macOS CI, no TCC needed)**
   - **Offline VideoToolbox test**: feed synthetic in-memory `CVPixelBuffer` frames into `VTCompressionSession` (allowing software-encoder fallback when virtualized CI runners lack hardware encoding) and assert valid SPS/PPS + IDR output, dynamic bitrate updates, and clean teardown.
   - **Frontend unit tests (`vitest`)**: binary packet parser, input/IME serializer, and Zustand store transitions.
   - **Browser E2E (`Playwright` with `channel: 'chrome'`)**: start `mirror` with `SyntheticFrameSource` (through real `VideoToolbox`) + `RecordingInputSink`, log in, connect over WSS, verify `WebCodecs` decodes non-blank H.264 frames onto `<canvas>` without leaking `VideoFrame` handles, and assert mouse/keyboard events round-trip to the backend. (Uses installed Chrome/Edge rather than Playwright's bundled open-source Chromium, which lacks H.264/HEVC decoders.)
3. **Tier 3 — Host Smoke Tests (`cargo test -- --ignored` / `just smoke`, local Mac only)**
   - 5-second live `ScreenCaptureKit` -> hardware `VideoToolbox` capture benchmark (FPS, encode latency p95, zero dropped/leaked frames), `IOPMAssertion` sanity check, and live `CGEvent` test.

## 8. Phased Roadmap

### Phase 1 — Minimal Viable Stream (MVP)
- [x] Persisted self-signed TLS cert (`rcgen` + `rustls`) with configurable SANs, loopback `--no-tls` option, password/token login, `Origin` check, and single-session preemption
- [x] Single main display (`CGMainDisplayID()`) native 2x HiDPI `ScreenCaptureKit` capture (+ `IOPMAssertion` display wake/keep-awake and still-frame quality refresh) → `VideoToolbox` H.264 real-time encoding (60 fps, 9 Mbps default avg / 17 Mbps peak for ~24 Mbps tunnels, no B-frames, on-demand IDR)
- [x] Compact binary WSS framing (video frame header with timestamp + keyframe flag, decode-ACK, `TCP_NODELAY`, drop-until-IDR backpressure, heartbeat)
- [x] Embedded React 19 + `WebCodecs` viewer rendering 1:1 to `<canvas>` with strict `VideoFrame.close()` cleanup and bitrate preset switcher
- [x] Mouse move/click/scroll (normalized coordinates) and keyboard injection via `CGEvent` with blur/disconnect modifier reset
- [x] `just package` / `just install-agent` workflow for signed windowless `Mirror.app` + `LaunchAgent` deployment (keeping `cargo run` for local dev)
- [ ] End-to-end verification over both LAN and a single ~24 Mbps SakuraFrp TCP tunnel

### Phase 2 — Daily-Driver Coding Polish
- [x] Dynamic bitrate adaptation / IDR recovery and resolution scaling options
- [x] Client-probed (`VideoDecoder.isConfigSupported()`) HEVC and HEVC 4:2:2 10-bit negotiation (native VideoToolbox, zero external deps) with automatic fallback to native 2x HiDPI H.264 / 4:2:0
- [x] Windows/Linux ↔ macOS modifier remapping (`Ctrl`/`Win`/`Alt` ↔ `Cmd`/`Option`), 1-click fullscreen `Keyboard Lock`, and IME (`compositionend`) Unicode input
- [x] Bidirectional clipboard sync and optional multi-display picker
- [x] Optional system audio streaming (ScreenCaptureKit audio → native AudioToolbox Opus → WebCodecs `AudioDecoder`)

### Phase 3 — Optional Enhancements
- [ ] Pluggable `str0m` WebRTC transport for lower-latency LAN/UDP sessions (with automatic WSS fallback)
- [ ] Custom TLS cert / reverse-proxy auth mode
- [ ] Optional WebGPU scaling/sharpening pass
