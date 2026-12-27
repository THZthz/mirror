set shell := ["bash", "-euo", "pipefail", "-c"]

app_name := "Mirror"
bundle_id := "dev.mirror.host"
codesign_identity := env_var_or_default("MIRROR_CODESIGN_IDENTITY", "Mirror Dev")
app_bundle := "build/Mirror.app"
config_dir := env_var("HOME") + "/.config/mirror"
launch_agent_plist := env_var("HOME") + "/Library/LaunchAgents/" + bundle_id + ".plist"

default:
    @just --list

# Install frontend dependencies
setup:
    npm --prefix web install

# Local development: run Rust backend directly (inherits Terminal/IDE TCC permissions)
dev-backend:
    cargo run -- --no-tls --bind 127.0.0.1:8443

# Local development: run Vite dev server proxied to Rust backend
dev-web:
    npm --prefix web run dev

# Build production web UI into web/dist (embedded via rust-embed)
build-web:
    npm --prefix web run build

# Build release binary with embedded web assets
build: build-web
    cargo build --release

# Run all Tier 1 Rust + frontend unit tests, lints, and type checks
test:
    npm --prefix web run typecheck
    npm --prefix web test -- --run
    cargo clippy --all-targets -- -D warnings
    cargo test

# Run Tier 2 Playwright browser E2E tests against the synthetic host (uses installed Chrome)
test-e2e: build-web
    cargo build
    npm --prefix web run test:e2e

# Run local Mac host smoke tests (Tier 3, requires TCC permissions)
smoke:
    cargo test -- --ignored --nocapture

# Deployment: assemble and sign windowless Mirror.app bundle for LaunchAgent TCC persistence
package: build
    #!/usr/bin/env bash
    set -euo pipefail
    rm -rf "{{app_bundle}}"
    mkdir -p "{{app_bundle}}/Contents/MacOS" "{{app_bundle}}/Contents/Resources"
    cp target/release/mirror "{{app_bundle}}/Contents/MacOS/mirror"
    cat <<EOF > "{{app_bundle}}/Contents/Info.plist"
    <?xml version="1.0" encoding="UTF-8"?>
    <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
    <plist version="1.0">
    <dict>
      <key>CFBundleExecutable</key><string>mirror</string>
      <key>CFBundleIdentifier</key><string>{{bundle_id}}</string>
      <key>CFBundleName</key><string>{{app_name}}</string>
      <key>CFBundlePackageType</key><string>APPL</string>
      <key>CFBundleShortVersionString</key><string>0.1.0</string>
      <key>LSUIElement</key><true/>
    </dict>
    </plist>
    EOF
    codesign -s "{{codesign_identity}}" -f --deep "{{app_bundle}}"
    echo "Packaged and signed {{app_bundle}}"

# Deployment: install signed Mirror.app into /Applications, reset login attempt log, and register LaunchAgent
install-agent: package
    #!/usr/bin/env bash
    set -euo pipefail
    launchctl bootout "gui/$(id -u)" "{{launch_agent_plist}}" 2>/dev/null || true
    if [[ -n "${MIRROR_STATE_DIR:-}" ]]; then
      state_dir="${MIRROR_STATE_DIR}"
    elif [[ -n "${XDG_STATE_HOME:-}" && "${XDG_STATE_HOME}" = /* ]]; then
      state_dir="${XDG_STATE_HOME}/mirror"
    else
      state_dir="$HOME/.local/state/mirror"
    fi
    mkdir -p "$state_dir"
    rm -f "$state_dir/login-attempts.json" "$state_dir/.login-attempts.json.tmp."*
    rm -rf "/Applications/Mirror.app"
    cp -R "{{app_bundle}}" "/Applications/Mirror.app"
    mkdir -p "{{config_dir}}" "$HOME/Library/LaunchAgents"
    cat <<EOF > "{{launch_agent_plist}}"
    <?xml version="1.0" encoding="UTF-8"?>
    <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
    <plist version="1.0">
    <dict>
      <key>Label</key><string>{{bundle_id}}</string>
      <key>ProcessType</key><string>Interactive</string>
      <key>ProgramArguments</key>
      <array>
        <string>/Applications/Mirror.app/Contents/MacOS/mirror</string>
      </array>
      <key>WorkingDirectory</key><string>{{config_dir}}</string>
      <key>RunAtLoad</key><true/>
      <key>KeepAlive</key><true/>
      <key>StandardOutPath</key><string>/tmp/mirror.stdout.log</string>
      <key>StandardErrorPath</key><string>/tmp/mirror.stderr.log</string>
    </dict>
    </plist>
    EOF
    launchctl bootstrap "gui/$(id -u)" "{{launch_agent_plist}}"
    echo "Installed LaunchAgent {{launch_agent_plist}} (reset login attempts in $state_dir; production config in {{config_dir}}/.env)"
