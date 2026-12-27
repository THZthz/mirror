#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "typer>=0.12.0",
#   "rich>=13.7.0",
# ]
# ///
"""Development and operations CLI for the Mirror macOS remote desktop host."""

from __future__ import annotations

import enum
import ipaddress
import json
import os
import re
import secrets
import shutil
import signal
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Annotated, NamedTuple

import typer
from rich.console import Console
from rich.markup import escape as rich_escape
from rich.panel import Panel
from rich.table import Table

REPO_ROOT = Path(__file__).resolve().parent.parent
BUNDLE_ID = "dev.mirror.host"
APP_BUNDLE = REPO_ROOT / "build" / "Mirror.app"
INSTALLED_APP = Path("/Applications/Mirror.app")
CONFIG_DIR = Path.home() / ".config" / "mirror"
ENV_FILE = CONFIG_DIR / ".env"
LAUNCH_AGENT_PLIST = Path.home() / "Library" / "LaunchAgents" / f"{BUNDLE_ID}.plist"
STDOUT_LOG = Path("/tmp/mirror.stdout.log")
STDERR_LOG = Path("/tmp/mirror.stderr.log")
SAKURA_BIN = Path.home() / ".local" / "bin" / "sakura"
DEFAULT_CODESIGN_IDENTITY = "Mirror Dev"
ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")

console = Console()
app = typer.Typer(
    name="mirror-dev",
    help="Development and operations CLI for Mirror (managed by uv).",
    no_args_is_help=True,
    rich_markup_mode="rich",
)
service_app = typer.Typer(help="Manage the Mirror LaunchAgent background service.")
config_app = typer.Typer(help="Manage ~/.config/mirror/.env settings, password, and TLS SANs.")
tunnel_app = typer.Typer(help="Manage SakuraFrp (frpc) tunnels and launchd daemon.")
app.add_typer(service_app, name="service")
app.add_typer(config_app, name="config")
app.add_typer(tunnel_app, name="tunnel")


class OpenTarget(str, enum.Enum):
    tunnel = "tunnel"
    lan = "lan"
    local = "local"


class WebDeployMode(str, enum.Enum):
    auto = "auto"
    agent = "agent"
    dev = "dev"


def run_cmd(
    cmd: list[str],
    *,
    cwd: Path | None = None,
    env: dict[str, str] | None = None,
    check: bool = True,
) -> subprocess.CompletedProcess[str]:
    merged_env = os.environ.copy()
    if env:
        merged_env.update(env)
    try:
        return subprocess.run(cmd, cwd=cwd or REPO_ROOT, env=merged_env, check=check)
    except FileNotFoundError:
        console.print(f"[red]Command not found: {rich_escape(cmd[0])}[/red]")
        raise typer.Exit(127)
    except subprocess.CalledProcessError as exc:
        console.print(f"[red]Command failed (exit {exc.returncode}):[/red] {rich_escape(' '.join(cmd))}")
        raise typer.Exit(exc.returncode)


def capture_cmd(
    cmd: list[str],
    *,
    cwd: Path | None = None,
    timeout: float | None = 15.0,
) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            cmd,
            cwd=cwd or REPO_ROOT,
            capture_output=True,
            text=True,
            check=False,
            timeout=timeout,
        )
    except FileNotFoundError:
        return subprocess.CompletedProcess(cmd, returncode=127, stdout="", stderr=f"Command not found: {cmd[0]}")
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(cmd, returncode=124, stdout="", stderr=f"Command timed out: {' '.join(cmd)}")


_DOUBLE_QUOTE_UNESCAPE_RE = re.compile(r'\\(["\\$nrt])')
_DOUBLE_QUOTE_UNESCAPE_MAP = {
    '"': '"',
    "\\": "\\",
    "$": "$",
    "n": "\n",
    "r": "\r",
    "t": "\t",
}


def parse_env_file(path: Path = ENV_FILE) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.exists():
        return values
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].strip()
        if "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and val[0] == "'" and val[-1] == "'":
            val = val[1:-1]
        elif len(val) >= 2 and val[0] == '"' and val[-1] == '"':
            val = _DOUBLE_QUOTE_UNESCAPE_RE.sub(
                lambda m: _DOUBLE_QUOTE_UNESCAPE_MAP[m.group(1)],
                val[1:-1],
            )
        elif " #" in val:
            val = val.split(" #", 1)[0].rstrip()
        if key:
            values[key] = val
    return values


def format_env_value(value: str) -> str:
    needs_quote = any(ch.isspace() for ch in value) or any(ch in value for ch in ('#', '$', "'", '"', '\\'))
    if not needs_quote:
        return value
    if "'" not in value:
        return f"'{value}'"
    escaped = value.replace("\\", "\\\\").replace('"', '\\"').replace("$", "\\$")
    return f'"{escaped}"'


def write_env_key(key: str, value: str, path: Path = ENV_FILE) -> None:
    if not ENV_KEY_RE.match(key):
        console.print(f"[red]Invalid environment key '{key}': must match ^[A-Za-z_][A-Za-z0-9_]*$.[/red]")
        raise typer.Exit(2)
    if "\n" in value or "\r" in value:
        console.print("[red]Environment value cannot contain newline characters.[/red]")
        raise typer.Exit(2)

    path.parent.mkdir(parents=True, exist_ok=True)
    lines: list[str] = []
    if path.exists():
        lines = path.read_text(encoding="utf-8").splitlines()
    else:
        example = REPO_ROOT / ".env.example"
        if example.exists():
            lines = example.read_text(encoding="utf-8").splitlines()

    formatted_val = format_env_value(value)
    replaced = False
    new_lines: list[str] = []
    for line in lines:
        stripped = line.strip()
        candidate = stripped[len("export ") :].strip() if stripped.startswith("export ") else stripped
        if candidate and not candidate.startswith("#") and "=" in candidate:
            k = candidate.split("=", 1)[0].strip()
            if k == key:
                if not replaced:
                    new_lines.append(f"{key}={formatted_val}")
                    replaced = True
                continue
        new_lines.append(line)
    if not replaced:
        new_lines.append(f"{key}={formatted_val}")

    payload = "\n".join(new_lines) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=".env.", suffix=".tmp", dir=path.parent)
    tmp_path = Path(tmp_name)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
        os.replace(tmp_path, path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


def mask_password(pw: str) -> str:
    if not pw:
        return ""
    if len(pw) <= 8:
        return "*" * 8
    return f"{pw[:3]}{'*' * (len(pw) - 5)}{pw[-2:]}"


def get_data_dir(env_vals: dict[str, str]) -> Path:
    raw = env_vals.get("MIRROR_DATA_DIR", "").strip()
    if raw:
        return Path(raw)
    return CONFIG_DIR


def get_cert_file(env_vals: dict[str, str]) -> Path:
    return get_data_dir(env_vals) / "cert.pem"


def get_scheme(env_vals: dict[str, str]) -> str:
    return "http" if env_vals.get("MIRROR_NO_TLS", "false").strip().lower() in ("true", "1", "yes", "on") else "https"


def get_target_identity(override: str | None = None) -> str:
    return override or os.environ.get("MIRROR_CODESIGN_IDENTITY") or DEFAULT_CODESIGN_IDENTITY


def parse_host_port(
    bind: str,
    default_host: str = "127.0.0.1",
    default_port: int = 8443,
    *,
    strict: bool = False,
) -> tuple[str, int]:
    s = bind.strip()
    if s.startswith("[") and "]:" in s:
        host, port_s = s[1:].rsplit("]:", 1)
    elif ":" in s and not s.startswith("["):
        host, port_s = s.rsplit(":", 1)
    else:
        if strict:
            raise ValueError(f"Invalid host:port '{bind}'")
        return default_host, default_port
    try:
        port = int(port_s)
    except ValueError as exc:
        if strict:
            raise ValueError(f"Invalid port in '{bind}'") from exc
        return default_host, default_port
    if not (1 <= port <= 65535):
        if strict:
            raise ValueError(f"Port out of range (1-65535) in '{bind}'")
        return default_host, default_port
    if not host and strict:
        raise ValueError(f"Missing host in '{bind}'")
    return (host or default_host), port


class LocalAddress(NamedTuple):
    interface: str
    address: ipaddress.IPv4Address
    category: str

    @property
    def label(self) -> str:
        prefix = "Direct · " if self.address.is_link_local else ""
        return f"{prefix}{self.category} ({self.interface})"


def parse_local_addresses(ifconfig: str, hardware_ports: str) -> list[LocalAddress]:
    """Match active IPv4 aliases to hardware ports, including devices without a route."""
    ports = {
        device: name.strip().lower()
        for name, device in re.findall(
            r"(?m)^Hardware Port:\s*(.+)\nDevice:\s*(\S+)", hardware_ports
        )
    }
    addresses: list[LocalAddress] = []
    for block in re.split(r"(?m)^(?=\S+:\s+flags=)", ifconfig):
        header = re.match(r"(\S+):\s+flags=[^<\n]*<([^>]*)>", block)
        if not header:
            continue
        device, flags_text = header.groups()
        flags = flags_text.split(",")
        if (
            "UP" not in flags
            or "LOOPBACK" in flags
            or "POINTOPOINT" in flags
            or device.startswith(("utun", "ppp", "ipsec"))
        ):
            continue
        status = re.search(r"(?m)^\s*status:\s*(\S+)", block)
        if status and status.group(1) != "active":
            continue
        port = ports.get(device, "")
        if "thunderbolt bridge" in port or (not port and device == "bridge0"):
            category = "Thunderbolt Bridge"
        elif port in ("wi-fi", "wifi", "airport") or "802.11" in block:
            category = "Wi-Fi"
        elif device.startswith("en") or "ethernet" in port:
            category = "Ethernet LAN"
        else:
            category = "LAN"
        for raw in re.findall(r"(?m)^\s*inet\s+(\S+)", block):
            try:
                ip = ipaddress.IPv4Address(raw)
            except ipaddress.AddressValueError:
                continue
            if ip.is_loopback or ip.is_unspecified or ip.is_multicast:
                continue
            entry = LocalAddress(device, ip, category)
            if entry not in addresses:
                addresses.append(entry)
    return addresses


def discover_local_addresses() -> list[LocalAddress]:
    interfaces = capture_cmd(["ifconfig", "-a"], timeout=3.0)
    ports = capture_cmd(["networksetup", "-listallhardwareports"], timeout=3.0)
    return parse_local_addresses(interfaces.stdout, ports.stdout)


def bonjour_hostname() -> str | None:
    result = capture_cmd(["scutil", "--get", "LocalHostName"], timeout=3.0)
    name = result.stdout.strip().lower().rstrip(".").removesuffix(".local")
    if result.returncode == 0 and re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", name):
        return f"{name}.local"
    return None


def local_urls(env_vals: dict[str, str], scheme: str, port: int) -> list[tuple[str, str]]:
    bind, _ = parse_host_port(env_vals.get("MIRROR_BIND", "0.0.0.0:8443"))
    wildcard = bind in ("0.0.0.0", "::")
    urls = [
        (entry.label, f"{scheme}://{entry.address}:{port}")
        for entry in discover_local_addresses()
        if wildcard or str(entry.address) == bind
    ]
    if wildcard and (name := bonjour_hostname()):
        urls.append(("Bonjour", f"{scheme}://{name}:{port}"))
    return urls


def get_launchagent_info() -> dict[str, str]:
    uid = os.getuid()
    res = capture_cmd(["launchctl", "print", f"gui/{uid}/{BUNDLE_ID}"], timeout=5.0)
    if res.returncode != 0:
        return {"state": "unloaded", "pid": "-"}
    state = "unknown"
    pid = "-"
    for line in res.stdout.splitlines():
        s = line.strip()
        if s.startswith("state = ") and state == "unknown":
            state = s.split("=", 1)[1].strip()
        elif s.startswith("pid = ") and pid == "-":
            pid = s.split("=", 1)[1].strip()
    return {"state": state, "pid": pid}


def get_listening_sockets(port: int) -> list[tuple[str, str]]:
    """Return list of (command, pid) tuples listening on the given TCP port."""
    res = capture_cmd(["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN"], timeout=5.0)
    if res.returncode != 0:
        return []
    sockets: list[tuple[str, str]] = []
    for ln in res.stdout.splitlines()[1:]:
        parts = ln.split()
        if len(parts) >= 2:
            sockets.append((parts[0], parts[1]))
    return sockets


def get_codesign_identities() -> list[str]:
    res = capture_cmd(["security", "find-identity", "-v", "-p", "codesigning"], timeout=10.0)
    if res.returncode != 0:
        return []
    return re.findall(r'"([^"]+)"', res.stdout)


def validate_codesign_identity(chosen: str) -> None:
    if chosen == "-":
        return
    identities = get_codesign_identities()
    if chosen not in identities:
        console.print(
            f"[red]Code-signing identity '{chosen}' not found in Keychain.[/red]\n"
            "Create a self-signed Code Signing certificate in Keychain Access or pass `--identity -`."
        )
        raise typer.Exit(1)


def get_app_signature(app_path: Path) -> str:
    if not app_path.exists():
        return "not installed"
    res = capture_cmd(["codesign", "-dv", "--verbose=2", str(app_path)], timeout=10.0)
    output = res.stderr + "\n" + res.stdout
    auth = re.search(r"Authority=(.+)", output)
    ident = re.search(r"Identifier=(.+)", output)
    if auth:
        return f"{auth.group(1).strip()} ({ident.group(1).strip() if ident else 'unknown'})"
    if "Signature=adhoc" in output:
        return f"ad-hoc ({ident.group(1).strip() if ident else 'unknown'})"
    return "unsigned / invalid"


def get_cert_summary(env_vals: dict[str, str]) -> str:
    cert_file = get_cert_file(env_vals)
    if not cert_file.exists():
        return f"not generated ({cert_file})"
    res = capture_cmd(["openssl", "x509", "-in", str(cert_file), "-noout", "-enddate"], timeout=5.0)
    if res.returncode != 0:
        return str(cert_file)
    end = ""
    for line in res.stdout.splitlines():
        s = line.strip()
        if s.startswith("notAfter="):
            end = s.split("=", 1)[1]
    return f"{cert_file} (expires {end})" if end else str(cert_file)


def require_sakura() -> Path:
    if not SAKURA_BIN.exists():
        console.print(f"[red]SakuraFrp helper not found: {SAKURA_BIN}[/red]")
        raise typer.Exit(1)
    if not os.access(SAKURA_BIN, os.X_OK):
        console.print(f"[red]SakuraFrp helper is not executable: {SAKURA_BIN}[/red]")
        raise typer.Exit(1)
    return SAKURA_BIN


def require_launchagent_plist() -> Path:
    if not LAUNCH_AGENT_PLIST.exists():
        console.print(
            f"[red]LaunchAgent plist not found: {LAUNCH_AGENT_PLIST}[/red]\n"
            "Run `mirror-dev.py deploy` first to install the LaunchAgent."
        )
        raise typer.Exit(1)
    return LAUNCH_AGENT_PLIST


def fetch_sakura_tunnels_and_nodes(
    sakura: Path,
) -> tuple[list[dict[str, object]] | None, dict[str, dict[str, object]], int]:
    """Fetch SakuraFrp tunnels and node metadata. Returns (tunnels, nodes, exit_code)."""
    tunnels_res = capture_cmd([str(sakura), "api", "/tunnels"], timeout=10.0)
    if tunnels_res.returncode != 0:
        return None, {}, tunnels_res.returncode
    try:
        parsed_tunnels = json.loads(tunnels_res.stdout)
    except json.JSONDecodeError:
        return None, {}, 1
    if not isinstance(parsed_tunnels, list):
        return None, {}, 1

    nodes: dict[str, dict[str, object]] = {}
    nodes_res = capture_cmd([str(sakura), "api", "/nodes"], timeout=10.0)
    if nodes_res.returncode == 0:
        try:
            parsed_nodes = json.loads(nodes_res.stdout)
            if isinstance(parsed_nodes, dict):
                nodes = parsed_nodes
        except json.JSONDecodeError:
            pass

    return parsed_tunnels, nodes, 0


def get_sakura_mirror_tunnel() -> dict[str, object] | None:
    if not SAKURA_BIN.exists() or not os.access(SAKURA_BIN, os.X_OK):
        return None
    tunnels, nodes, _ = fetch_sakura_tunnels_and_nodes(SAKURA_BIN)
    if not tunnels:
        return None

    target = next(
        (t for t in tunnels if isinstance(t, dict) and str(t.get("name", "")).upper() == "MIRROR"),
        None,
    )
    if not target:
        return None

    node_info = nodes.get(str(target.get("node", "")), {})
    host = node_info.get("host") if isinstance(node_info, dict) else None
    result = dict(target)
    result["node_host"] = host
    return result


def get_bind_port(env_vals: dict[str, str]) -> int:
    bind = env_vals.get("MIRROR_BIND", "0.0.0.0:8443")
    try:
        _, port = parse_host_port(bind, strict=True)
        return port
    except ValueError:
        console.print(f"[yellow]Warning: invalid MIRROR_BIND '{rich_escape(bind)}'; defaulting to port 8443.[/yellow]")
        return 8443


@app.command()
def status(
    show_password: Annotated[
        bool, typer.Option("--show-password", help="Display access password in plain text.")
    ] = False,
) -> None:
    """Show Mirror service, code-signing, TLS, config, and SakuraFrp tunnel status."""
    env_vals = parse_env_file()
    port = get_bind_port(env_vals)
    agent = get_launchagent_info()
    sockets = get_listening_sockets(port)
    identities = get_codesign_identities()
    target_ident = get_target_identity()
    tunnel = get_sakura_mirror_tunnel()

    table = Table(title="Mirror Host Status", show_header=False, box=None, padding=(0, 2))
    table.add_column("Item", style="bold cyan", no_wrap=True)
    table.add_column("Value")

    state_color = "green" if agent["state"] == "running" else "yellow"
    table.add_row("LaunchAgent", f"[{state_color}]{agent['state']}[/{state_color}] (pid: {agent['pid']})")

    if sockets:
        noun = "socket" if len(sockets) == 1 else "sockets"
        mirror_match = any(
            cmd.lower() == "mirror" or (agent["pid"] != "-" and pid == agent["pid"])
            for cmd, pid in sockets
        )
        if mirror_match:
            port_display = f"[green]LISTENING[/green] ({len(sockets)} {noun})"
        else:
            owners = ", ".join(sorted({f"{cmd}:{pid}" for cmd, pid in sockets}))
            port_display = f"[yellow]OCCUPIED BY OTHER[/yellow] ({rich_escape(owners)})"
    else:
        port_display = "[red]NOT LISTENING[/red]"
    table.add_row(f"Port {port}", port_display)

    table.add_row("Installed App", rich_escape(get_app_signature(INSTALLED_APP)))
    ident_ok = target_ident == "-" or target_ident in identities
    ident_escaped = rich_escape(target_ident)
    ident_str = (
        f"[green]{ident_escaped} (valid)[/green]"
        if ident_ok
        else f"[red]{ident_escaped} (missing in Keychain)[/red]"
    )
    table.add_row("Codesign Identity", ident_str)
    table.add_row("TLS Cert", rich_escape(get_cert_summary(env_vals)))

    pw = env_vals.get("MIRROR_PASSWORD", "")
    if not pw:
        pw_display = "[red]not set[/red]"
    elif show_password:
        pw_display = f"[bold yellow]{rich_escape(pw)}[/bold yellow]"
    else:
        pw_display = f"{rich_escape(mask_password(pw))}  (use --show-password)"
    table.add_row("Access Password", pw_display)
    table.add_row(
        "Stream Profile",
        rich_escape(
            f"{env_vals.get('MIRROR_PROFILE', 'tunnel')} | "
            f"{env_vals.get('MIRROR_FPS', '60')} fps | "
            f"{env_vals.get('MIRROR_BITRATE_KBPS', '9000')}/{env_vals.get('MIRROR_MAX_BITRATE_KBPS', '17000')} kbps | "
            f"HiDPI={env_vals.get('MIRROR_HIDPI', 'true')}"
        ),
    )

    scheme = get_scheme(env_vals)
    for label, url in local_urls(env_vals, scheme, port):
        table.add_row(rich_escape(label), rich_escape(url))
    bind, _ = parse_host_port(env_vals.get("MIRROR_BIND", "0.0.0.0:8443"))
    if bind in ("0.0.0.0", "127.0.0.1", "::", "::1"):
        loopback = "[::1]" if ":" in bind else "127.0.0.1"
        table.add_row("Local URL", rich_escape(f"{scheme}://{loopback}:{port}"))
    if scheme == "https":
        table.add_row("TLS names", "config sync-sans  [dim](add --include-link-local for 169.254.x.x)[/dim]")

    if tunnel:
        online = bool(tunnel.get("online"))
        t_state = "[green]online[/green]" if online else "[red]offline[/red]"
        host = rich_escape(str(tunnel.get("node_host") or "frp-node"))
        remote = rich_escape(str(tunnel.get("remote", "?")))
        tid = rich_escape(str(tunnel.get("id", "?")))
        table.add_row("SakuraFrp Tunnel", f"#{tid} MIRROR {t_state} -> {scheme}://{host}:{remote}")
    else:
        table.add_row("SakuraFrp Tunnel", "[dim]MIRROR tunnel not found or frpc not running[/dim]")

    console.print(Panel(table, expand=False))


def _terminate_process_group(proc: subprocess.Popen[bytes], sig: int) -> None:
    if proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, sig)
    except ProcessLookupError:
        pass
    except PermissionError:
        if sig == signal.SIGKILL:
            proc.kill()
        else:
            proc.terminate()


@app.command()
def dev(
    synthetic: Annotated[
        bool, typer.Option("--synthetic", help="Use synthetic capture source (no Screen Recording TCC needed).")
    ] = False,
    backend_only: Annotated[bool, typer.Option("--backend-only", help="Run only the Rust backend.")] = False,
    web_only: Annotated[bool, typer.Option("--web-only", help="Run only the Vite dev server.")] = False,
    bind: Annotated[str, typer.Option("--bind", help="Backend bind address.")] = "127.0.0.1:8443",
) -> None:
    """Start local development servers (Rust backend + Vite hot reload)."""
    if backend_only and web_only:
        console.print("[red]--backend-only and --web-only cannot be used together.[/red]")
        raise typer.Exit(2)

    procs: list[subprocess.Popen[bytes]] = []
    stop_requested = False

    def request_stop(*_args: object) -> None:
        nonlocal stop_requested
        stop_requested = True

    try:
        bind_host, bind_port = parse_host_port(bind, strict=True)
    except ValueError as exc:
        console.print(f"[red]{rich_escape(str(exc))}[/red]")
        raise typer.Exit(2)

    if not web_only:
        try:
            ip_obj = ipaddress.ip_address(bind_host)
        except ValueError:
            console.print(
                f"[red]Invalid --bind IP '{rich_escape(bind_host)}': backend requires a numeric loopback IP "
                "(e.g. 127.0.0.1:8443 or [::1]:8443).[/red]"
            )
            raise typer.Exit(2)
        if not ip_obj.is_loopback:
            console.print(
                f"[red]--bind '{rich_escape(bind)}' is not a loopback address: "
                "dev mode passes --no-tls, which the backend only permits on loopback (e.g. 127.0.0.1:8443 or [::1]:8443).[/red]"
            )
            raise typer.Exit(2)

    proxy_host = "localhost" if bind_host in ("0.0.0.0", "::", "") else bind_host
    if ":" in proxy_host and not (proxy_host.startswith("[") and proxy_host.endswith("]")):
        proxy_host = f"[{proxy_host}]"

    def cleanup() -> None:
        signal.signal(signal.SIGINT, signal.default_int_handler)
        for p in procs:
            _terminate_process_group(p, signal.SIGTERM)
        deadline = time.time() + 5.0
        for p in procs:
            while p.poll() is None and time.time() < deadline:
                time.sleep(0.1)
            if p.poll() is None:
                _terminate_process_group(p, signal.SIGKILL)
                try:
                    p.wait(timeout=1.0)
                except subprocess.TimeoutExpired:
                    pass

    signal.signal(signal.SIGINT, request_stop)
    signal.signal(signal.SIGTERM, request_stop)

    try:
        if not web_only:
            backend_cmd = ["cargo", "run", "--", "--no-tls", "--bind", bind]
            if synthetic:
                backend_cmd.append("--synthetic")
            console.print(f"[cyan]Starting backend:[/cyan] {' '.join(backend_cmd)}")
            procs.append(subprocess.Popen(backend_cmd, cwd=REPO_ROOT, start_new_session=True))

        if not backend_only:
            web_cmd = ["npm", "--prefix", "web", "run", "dev"]
            web_env = os.environ.copy()
            web_env["MIRROR_DEV_HOST"] = proxy_host
            web_env["MIRROR_DEV_PORT"] = str(bind_port)
            console.print(
                f"[cyan]Starting web dev server:[/cyan] {' '.join(web_cmd)} "
                f"(proxy -> {proxy_host}:{bind_port})"
            )
            procs.append(subprocess.Popen(web_cmd, cwd=REPO_ROOT, env=web_env, start_new_session=True))

        exit_code = 0
        while not stop_requested:
            for p in procs:
                code = p.poll()
                if code is not None:
                    console.print(
                        f"[yellow]Child process exited (code={code}); stopping remaining processes...[/yellow]"
                    )
                    exit_code = code
                    stop_requested = True
                    break
            if not stop_requested:
                time.sleep(0.2)
    except FileNotFoundError as exc:
        console.print(f"[red]Command not found: {exc.filename}[/red]")
        exit_code = 127
    finally:
        cleanup()

    if exit_code != 0:
        raise typer.Exit(exit_code)


@app.command()
def build(
    web_only: Annotated[bool, typer.Option("--web-only", help="Build only the frontend assets.")] = False,
    rust_only: Annotated[bool, typer.Option("--rust-only", help="Build only the Rust release binary.")] = False,
) -> None:
    """Build production web assets and the Rust release binary."""
    if web_only and rust_only:
        console.print("[red]--web-only and --rust-only cannot be used together.[/red]")
        raise typer.Exit(2)
    if not rust_only:
        console.print("[cyan]Building web UI...[/cyan]")
        run_cmd(["npm", "--prefix", "web", "run", "build"])
    if not web_only:
        console.print("[cyan]Building Rust release binary...[/cyan]")
        run_cmd(["cargo", "build", "--release"])
    console.print("[green]Build completed.[/green]")


@app.command()
def test(
    e2e: Annotated[
        bool, typer.Option("--e2e", help="Also run Playwright Chrome browser E2E tests against synthetic host.")
    ] = False,
    e2e_only: Annotated[
        bool, typer.Option("--e2e-only", help="Run only Playwright Chrome browser E2E tests.")
    ] = False,
    smoke: Annotated[
        bool, typer.Option("--smoke", help="Also run the live macOS TCC hardware-encode smoke test.")
    ] = False,
    smoke_only: Annotated[
        bool, typer.Option("--smoke-only", help="Run only the live macOS TCC smoke test.")
    ] = False,
) -> None:
    """Run frontend typecheck/tests, clippy, Rust tests, and optional Playwright E2E / smoke tests."""
    if e2e_only and smoke_only:
        console.print("[red]--e2e-only and --smoke-only cannot be used together.[/red]")
        raise typer.Exit(2)
    if not smoke_only and not e2e_only:
        steps = [
            (["npm", "--prefix", "web", "run", "typecheck"], "Frontend typecheck"),
            (["npm", "--prefix", "web", "test", "--", "--run"], "Frontend unit tests"),
            (["cargo", "clippy", "--all-targets", "--", "-D", "warnings"], "Rust clippy"),
            (["cargo", "test"], "Rust unit/integration tests"),
        ]
        for cmd, label in steps:
            console.print(f"[cyan]==> {label}[/cyan]")
            run_cmd(cmd)
    if e2e or e2e_only:
        e2e_steps = [
            (["npm", "--prefix", "web", "run", "build"], "Build web assets for E2E"),
            (["cargo", "build"], "Build host binary for E2E"),
            (["npm", "--prefix", "web", "run", "test:e2e"], "Playwright Chrome browser E2E"),
        ]
        for cmd, label in e2e_steps:
            console.print(f"[cyan]==> {label}[/cyan]")
            run_cmd(cmd)
    if smoke or smoke_only:
        console.print("[cyan]==> Live macOS TCC smoke test[/cyan]")
        run_cmd(["cargo", "test", "--", "--ignored", "--nocapture"])
    console.print("[green]All requested tests passed.[/green]")


@app.command()
def package(
    identity: Annotated[
        str | None,
        typer.Option("--identity", "-i", help="Override code-signing identity (use '-' for ad-hoc)."),
    ] = None,
) -> None:
    """Build and code-sign build/Mirror.app."""
    chosen = get_target_identity(identity)
    validate_codesign_identity(chosen)
    run_cmd(["just", "package"], env={"MIRROR_CODESIGN_IDENTITY": chosen})
    console.print(f"[green]Signed:[/green] {get_app_signature(APP_BUNDLE)}")


def _ensure_env_ready() -> None:
    if not ENV_FILE.exists():
        console.print(f"[yellow]{ENV_FILE} not found; initializing config with a generated password...[/yellow]")
        rotate_password(restart=False)
    else:
        existing_pw = parse_env_file().get("MIRROR_PASSWORD", "").strip()
        if not existing_pw or existing_pw == "change-me-to-a-strong-password":
            console.print(
                "[yellow]Warning: MIRROR_PASSWORD in ~/.config/mirror/.env is empty or still the example placeholder. "
                "Run `mirror-dev.py config rotate-password` to set a strong password.[/yellow]"
            )


def _detect_web_deploy_mode() -> WebDeployMode:
    agent = get_launchagent_info()
    if agent["state"] == "running":
        return WebDeployMode.agent
    env_vals = parse_env_file()
    sockets = get_listening_sockets(get_bind_port(env_vals))
    if any(cmd.lower() == "mirror" for cmd, _ in sockets):
        return WebDeployMode.dev
    if LAUNCH_AGENT_PLIST.exists() or INSTALLED_APP.exists():
        return WebDeployMode.agent
    return WebDeployMode.dev


@app.command()
def deploy(
    identity: Annotated[
        str | None,
        typer.Option("--identity", "-i", help="Override code-signing identity (use '-' for ad-hoc)."),
    ] = None,
) -> None:
    """Build, sign, install /Applications/Mirror.app, and bootstrap the LaunchAgent."""
    chosen = get_target_identity(identity)
    validate_codesign_identity(chosen)
    _ensure_env_ready()
    run_cmd(["just", "install-agent"], env={"MIRROR_CODESIGN_IDENTITY": chosen})
    time.sleep(1.0)
    status(show_password=False)


@app.command("deploy-web")
def deploy_web(
    mode: Annotated[
        WebDeployMode,
        typer.Option(
            "--mode",
            "-m",
            help=(
                "Publish mode: 'auto' detects running LaunchAgent vs dev server, "
                "'agent' rebuilds/restarts /Applications/Mirror.app, "
                "'dev' only builds web/dist."
            ),
        ),
    ] = WebDeployMode.auto,
    identity: Annotated[
        str | None,
        typer.Option("--identity", "-i", help="Override code-signing identity for agent mode (use '-' for ad-hoc)."),
    ] = None,
    skip_checks: Annotated[
        bool,
        typer.Option("--skip-checks", help="Skip frontend typecheck and unit tests before publishing."),
    ] = False,
    open_ui: Annotated[
        bool,
        typer.Option("--open", help="Open the Mirror web UI in the default browser after publishing."),
    ] = False,
    open_target: Annotated[
        OpenTarget | None,
        typer.Option(
            "--target",
            "-t",
            help="Browser endpoint to open when --open is set (defaults to local for dev mode, tunnel for agent mode).",
        ),
    ] = None,
) -> None:
    """Validate, build, and publish web frontend changes to the active Mirror host."""
    if not skip_checks:
        for cmd, label in (
            (["npm", "--prefix", "web", "run", "typecheck"], "Frontend typecheck"),
            (["npm", "--prefix", "web", "test", "--", "--run"], "Frontend unit tests"),
        ):
            console.print(f"[cyan]==> {label}[/cyan]")
            run_cmd(cmd)

    effective_mode = _detect_web_deploy_mode() if mode == WebDeployMode.auto else mode
    source = "detected" if mode == WebDeployMode.auto else "selected"
    console.print(f"[cyan]==> Web publish mode ({source}):[/cyan] {effective_mode.value}")

    if effective_mode == WebDeployMode.dev:
        console.print("[cyan]==> Building web UI into web/dist[/cyan]")
        run_cmd(["npm", "--prefix", "web", "run", "build"])
        console.print(
            "[green]Web frontend published to web/dist.[/green] "
            "Refresh the client webpage to load the updated UI."
        )
    else:
        chosen = get_target_identity(identity)
        validate_codesign_identity(chosen)
        _ensure_env_ready()
        console.print("[cyan]==> Rebuilding embedded web assets and restarting LaunchAgent[/cyan]")
        run_cmd(["just", "install-agent"], env={"MIRROR_CODESIGN_IDENTITY": chosen})
        time.sleep(1.0)
        status(show_password=False)
        console.print(
            "[green]Web frontend published to /Applications/Mirror.app.[/green] "
            "Refresh the client webpage to load the updated UI."
        )

    if open_ui:
        resolved_target = open_target or (
            OpenTarget.local if effective_mode == WebDeployMode.dev else OpenTarget.tunnel
        )
        open_browser(target=resolved_target)


def _maybe_restart_loaded_service(*, warn_if_uninstalled: bool = False) -> None:
    if not LAUNCH_AGENT_PLIST.exists():
        if warn_if_uninstalled:
            console.print("[yellow]LaunchAgent is not installed; skipping restart.[/yellow]")
        return
    if get_launchagent_info()["state"] == "unloaded":
        console.print(
            "[yellow]LaunchAgent is installed but currently stopped; skipping restart "
            "(run `mirror-dev.py service start` when ready).[/yellow]"
        )
        return
    service_restart()


@service_app.command("start")
def service_start() -> None:
    """Start the Mirror LaunchAgent."""
    plist = require_launchagent_plist()
    uid = os.getuid()
    if get_launchagent_info()["state"] == "unloaded":
        run_cmd(["launchctl", "bootstrap", f"gui/{uid}", str(plist)])
    run_cmd(["launchctl", "kickstart", "-k", f"gui/{uid}/{BUNDLE_ID}"])
    console.print("[green]Mirror LaunchAgent started.[/green]")


@service_app.command("stop")
def service_stop() -> None:
    """Stop the Mirror LaunchAgent."""
    uid = os.getuid()
    run_cmd(["launchctl", "bootout", f"gui/{uid}", str(LAUNCH_AGENT_PLIST)], check=False)
    console.print("[yellow]Mirror LaunchAgent stopped.[/yellow]")


@service_app.command("restart")
def service_restart() -> None:
    """Restart the Mirror LaunchAgent (apply config or TCC permission changes)."""
    plist = require_launchagent_plist()
    uid = os.getuid()
    if get_launchagent_info()["state"] == "unloaded":
        console.print("[yellow]LaunchAgent was not loaded; bootstrapping...[/yellow]")
        run_cmd(["launchctl", "bootstrap", f"gui/{uid}", str(plist)])
    run_cmd(["launchctl", "kickstart", "-k", f"gui/{uid}/{BUNDLE_ID}"])
    time.sleep(1.0)
    info = get_launchagent_info()
    console.print(f"[green]Restarted:[/green] state={info['state']} pid={info['pid']}")


@app.command()
def logs(
    lines: Annotated[int, typer.Option("-n", "--lines", min=1, help="Number of trailing lines to show.")] = 40,
    follow: Annotated[bool, typer.Option("-f", "--follow", help="Follow log output continuously.")] = False,
    stderr: Annotated[bool, typer.Option("--stderr", help="Read stderr log instead of stdout.")] = False,
) -> None:
    """View or tail Mirror LaunchAgent logs."""
    path = STDERR_LOG if stderr else STDOUT_LOG
    if not path.exists():
        console.print(f"[yellow]Log file not found: {path}[/yellow]")
        raise typer.Exit(1)
    cmd = ["tail", "-n", str(lines)]
    if follow:
        cmd.append("-f")
    cmd.append(str(path))
    os.execvp("tail", cmd)


@config_app.command("show")
def config_show(
    show_password: Annotated[
        bool, typer.Option("--show-password", help="Display MIRROR_PASSWORD in plain text.")
    ] = False,
) -> None:
    """Display ~/.config/mirror/.env entries."""
    if not ENV_FILE.exists():
        console.print(f"[yellow]{ENV_FILE} does not exist.[/yellow]")
        raise typer.Exit(1)
    vals = parse_env_file()
    table = Table(title=rich_escape(str(ENV_FILE)))
    table.add_column("Key", style="cyan")
    table.add_column("Value")
    for k, v in vals.items():
        if k == "MIRROR_PASSWORD" and not show_password and v:
            v = mask_password(v)
        table.add_row(rich_escape(k), rich_escape(v))
    console.print(table)


@config_app.command("set")
def config_set(
    key: Annotated[str, typer.Argument(help="Environment key, e.g. MIRROR_FPS or MIRROR_PASSWORD.")],
    value: Annotated[str, typer.Argument(help="New value.")],
    restart: Annotated[bool, typer.Option("--restart", "-r", help="Restart LaunchAgent after updating.")] = False,
) -> None:
    """Update a key in ~/.config/mirror/.env."""
    write_env_key(key, value)
    console.print(f"[green]Updated {rich_escape(key)} in {rich_escape(str(ENV_FILE))}[/green]")
    if restart:
        _maybe_restart_loaded_service(warn_if_uninstalled=True)


@config_app.command("rotate-password")
def rotate_password(
    restart: Annotated[
        bool, typer.Option("--restart/--no-restart", "-r", help="Restart LaunchAgent after updating.")
    ] = True,
) -> None:
    """Generate a new high-entropy MIRROR_PASSWORD and save it to ~/.config/mirror/.env."""
    new_pw = secrets.token_urlsafe(18)
    write_env_key("MIRROR_PASSWORD", new_pw)
    console.print(f"[green]New MIRROR_PASSWORD:[/green] [bold yellow]{rich_escape(new_pw)}[/bold yellow]")
    if restart:
        _maybe_restart_loaded_service()


@config_app.command("sync-sans")
def sync_sans(
    restart: Annotated[
        bool,
        typer.Option("--restart/--no-restart", "-r", help="Restart LaunchAgent to regenerate TLS cert if SANs changed."),
    ] = True,
    replace: Annotated[
        bool, typer.Option("--replace", help="Overwrite existing MIRROR_TLS_SANS instead of merging custom entries.")
    ] = False,
    include_link_local: Annotated[
        bool, typer.Option("--include-link-local", help="Include current 169.254.x.x addresses in the certificate.")
    ] = False,
) -> None:
    """Sync stable LAN addresses, Bonjour and SakuraFrp. Link-local IPs are opt-in."""
    env_vals = parse_env_file()
    existing = {
        item.strip().rstrip(".").lower()
        for item in env_vals.get("MIRROR_TLS_SANS", "").split(",") if item.strip()
    }
    sans = {"localhost", "127.0.0.1"}
    if not replace:
        sans.update(existing)
    if name := bonjour_hostname():
        sans.add(name)
    for entry in discover_local_addresses():
        if include_link_local or not entry.address.is_link_local:
            sans.add(str(entry.address))
    tunnel = get_sakura_mirror_tunnel()
    if tunnel and tunnel.get("node_host"):
        sans.add(str(tunnel["node_host"]).strip().lower())

    if sans == existing:
        console.print("[green]TLS SANs are up to date.[/green]")
        return
    san_csv = ",".join(sorted(sans))
    write_env_key("MIRROR_TLS_SANS", san_csv)
    console.print(
        f"[green]Updated MIRROR_TLS_SANS={rich_escape(san_csv)}[/green] "
        "[dim](Mirror will automatically regenerate cert.pem on restart if SANs changed)[/dim]"
    )
    if restart:
        _maybe_restart_loaded_service()


@app.command("open")
def open_browser(
    target: Annotated[
        OpenTarget,
        typer.Option("--target", "-t", help="Endpoint to open: tunnel, lan, or local."),
    ] = OpenTarget.tunnel,
    copy_password: Annotated[
        bool, typer.Option("--copy-password/--no-copy-password", "-c", help="Copy access password to clipboard.")
    ] = True,
) -> None:
    """Open the Mirror web UI in the default browser and optionally copy the password."""
    env_vals = parse_env_file()
    port = get_bind_port(env_vals)
    scheme = get_scheme(env_vals)

    url: str
    if target == OpenTarget.local:
        url = f"{scheme}://127.0.0.1:{port}"
    elif target == OpenTarget.lan:
        urls = local_urls(env_vals, scheme, port)
        if not urls:
            console.print("[red]No active LAN address for the configured bind.[/red]")
            raise typer.Exit(1)
        # Prefer a stable hardware address over virtual interfaces and ephemeral aliases.
        _, url = min(urls, key=lambda pair: pair[0].startswith(("Direct", "LAN")))
    else:
        tunnel = get_sakura_mirror_tunnel()
        if not tunnel or not tunnel.get("node_host") or not tunnel.get("remote"):
            console.print("[red]No active SakuraFrp MIRROR tunnel found; try --target lan or local.[/red]")
            raise typer.Exit(1)
        if not tunnel.get("online"):
            console.print("[red]SakuraFrp MIRROR tunnel is offline; check `tunnel status` or try --target lan.[/red]")
            raise typer.Exit(1)
        url = f"{scheme}://{tunnel['node_host']}:{tunnel['remote']}"

    if copy_password and env_vals.get("MIRROR_PASSWORD"):
        if shutil.which("pbcopy"):
            pb_res = subprocess.run(["pbcopy"], input=env_vals["MIRROR_PASSWORD"], text=True, check=False)
            if pb_res.returncode == 0:
                console.print("[dim]Copied access password to clipboard.[/dim]")
            else:
                console.print("[yellow]Warning: failed to copy password to clipboard via pbcopy.[/yellow]")

    console.print(f"[cyan]Opening:[/cyan] {url}")
    run_cmd(["open", url])


@tunnel_app.command("status")
def tunnel_status() -> None:
    """Show SakuraFrp frpc tunnel list and online endpoints."""
    sakura = require_sakura()
    tunnels, nodes, rc = fetch_sakura_tunnels_and_nodes(sakura)
    if tunnels is None:
        run_cmd([str(sakura), "status"], check=False)
        raise typer.Exit(rc or 1)

    table = Table(title="SakuraFrp Tunnels")
    table.add_column("ID", style="cyan", no_wrap=True)
    table.add_column("Name", style="bold")
    table.add_column("Type", no_wrap=True)
    table.add_column("Status", no_wrap=True)
    table.add_column("Local")
    table.add_column("Remote Endpoint")

    for t in tunnels:
        if not isinstance(t, dict):
            continue
        tid = str(t.get("id", "?"))
        name = str(t.get("name", ""))
        ttype = str(t.get("type", ""))
        online = bool(t.get("online"))
        state = "[green]online[/green]" if online else "[red]offline[/red]"
        local = f"{t.get('local_ip', '127.0.0.1')}:{t.get('local_port', '?')}"
        node_info = nodes.get(str(t.get("node", "")), {})
        host = node_info.get("host") if isinstance(node_info, dict) else None
        remote = f"{host}:{t.get('remote', '?')}" if host else str(t.get("remote", "?"))
        table.add_row(
            rich_escape(tid),
            rich_escape(name),
            rich_escape(ttype),
            state,
            rich_escape(local),
            rich_escape(remote),
        )

    console.print(table)


@tunnel_app.command("log")
def tunnel_log(
    lines: Annotated[int, typer.Option("-n", "--lines", min=1, help="Number of trailing lines to show.")] = 40,
    follow: Annotated[bool, typer.Option("-f", "--follow", help="Follow log output continuously.")] = False,
) -> None:
    """View or tail SakuraFrp frpc logs."""
    sakura = require_sakura()
    cmd = [str(sakura), "log", str(lines)]
    if follow:
        cmd.append("-f")
    os.execvp(str(sakura), cmd)


@tunnel_app.command("start")
def tunnel_start() -> None:
    """Start the SakuraFrp launchd daemon (sudo)."""
    sakura = require_sakura()
    run_cmd([str(sakura), "start"])


@tunnel_app.command("stop")
def tunnel_stop() -> None:
    """Stop the SakuraFrp launchd daemon — all tunnels go offline (sudo)."""
    sakura = require_sakura()
    console.print("[yellow]Warning: stopping frpc takes all SakuraFrp tunnels offline.[/yellow]")
    run_cmd([str(sakura), "stop"])


@tunnel_app.command("restart")
def tunnel_restart() -> None:
    """Restart the SakuraFrp launchd daemon without reloading plist (sudo)."""
    sakura = require_sakura()
    run_cmd([str(sakura), "restart"])


@tunnel_app.command("reload")
def tunnel_reload() -> None:
    """Stop and start SakuraFrp so launchd reloads an edited plist (sudo)."""
    sakura = require_sakura()
    console.print("[yellow]Running stop && start to reload launchd plist...[/yellow]")
    run_cmd([str(sakura), "stop"])
    run_cmd([str(sakura), "start"])
    time.sleep(1.5)
    tunnel_status()


@tunnel_app.command("plist")
def tunnel_plist() -> None:
    """Edit the SakuraFrp launchd plist with sudo."""
    sakura = require_sakura()
    os.execvp(str(sakura), [str(sakura), "plist"])


@tunnel_app.command("api")
def tunnel_api(
    api_path: Annotated[str, typer.Argument(help="API path, e.g. /tunnels or /nodes.")],
) -> None:
    """Query the SakuraFrp v4 API (GET /v4<path>)."""
    sakura = require_sakura()
    res = capture_cmd([str(sakura), "api", api_path])
    if res.returncode != 0:
        console.print(rich_escape(res.stderr) if res.stderr else f"[red]Request failed (code={res.returncode})[/red]")
        raise typer.Exit(res.returncode)
    try:
        console.print_json(res.stdout)
    except Exception:
        print(res.stdout)


if __name__ == "__main__":
    app()
