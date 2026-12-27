# /// script
# requires-python = ">=3.11"
# dependencies = ["typer>=0.12.0", "rich>=13.7.0"]
# ///
"""Offline fixtures for interface discovery and certificate name selection."""

import importlib.util
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "mirror_dev", Path(__file__).resolve().parents[1] / "scripts" / "mirror-dev.py"
)
dev = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dev)

PORTS = """Hardware Port: Thunderbolt Bridge
Device: bridge0

Hardware Port: Wi-Fi
Device: en3

Hardware Port: USB 10/100/1000 LAN
Device: en7
"""
INTERFACES = """lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384
    inet 127.0.0.1 netmask 0xff000000
en3: flags=8863<UP,BROADCAST,RUNNING,MULTICAST> mtu 1500
    inet6 fe80::1%en3 prefixlen 64
    inet 192.168.1.2 netmask 0xffffff00
    status: active
bridge0: flags=8863<UP,BROADCAST,RUNNING,MULTICAST> mtu 1500
    inet 169.254.23.9 netmask 0xffff0000
    status: active
en7: flags=8863<UP,BROADCAST,RUNNING,MULTICAST> mtu 1500
    inet 10.0.0.1 netmask 0xffffff00
    inet 169.254.1.5 netmask 0xffff0000
    status: active
en8: flags=8863<UP,BROADCAST,RUNNING,MULTICAST> mtu 1500
    inet 10.0.0.2 netmask 0xffffff00
    status: inactive
en9: flags=8822<BROADCAST,MULTICAST> mtu 1500
    inet 10.0.0.3 netmask 0xffffff00
utun5: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1380
    inet 10.8.0.17 --> 10.8.0.17 netmask 0xffffffff
utun6: flags=8041<UP,RUNNING,MULTICAST> mtu 1380
    inet 10.8.0.18 netmask 0xffffff00
ppp0: flags=8041<UP,RUNNING,MULTICAST> mtu 1500
    inet 10.8.0.19 netmask 0xffffff00
ipsec1: flags=8041<UP,RUNNING,MULTICAST> mtu 1500
    inet 10.8.0.20 netmask 0xffffff00
vpn0: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1500
    inet 10.8.0.21 netmask 0xffffff00
"""


def discovery_output(cmd, **_):
    output = {
        ("networksetup", "-listallhardwareports"): PORTS,
        ("ifconfig", "-a"): INTERFACES,
        ("scutil", "--get", "LocalHostName"): "Studio-Mac\n",
    }[tuple(cmd)]
    return subprocess.CompletedProcess(cmd, 0, output)


class LocalDiscovery(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(dev, "capture_cmd", side_effect=discovery_output))

    def test_urls_use_all_active_aliases_and_respect_bind(self):
        urls = dev.local_urls({}, "https", 8443)
        self.assertEqual(urls, [
            ("Wi-Fi (en3)", "https://192.168.1.2:8443"),
            ("Direct · Thunderbolt Bridge (bridge0)", "https://169.254.23.9:8443"),
            ("Ethernet LAN (en7)", "https://10.0.0.1:8443"),
            ("Direct · Ethernet LAN (en7)", "https://169.254.1.5:8443"),
            ("Bonjour", "https://studio-mac.local:8443"),
        ])
        self.assertEqual(dev.local_urls({"MIRROR_BIND": "127.0.0.1:8443"}, "http", 8443), [])
        self.assertEqual(dev.local_urls({"MIRROR_BIND": "10.0.0.1:8443"}, "https", 8443), urls[2:3])

    def test_tunnel_addresses_require_explicit_sans(self):
        addresses = dev.discover_local_addresses()
        self.assertEqual({entry.interface for entry in addresses}, {"en3", "bridge0", "en7"})
        env = {"MIRROR_TLS_SANS": "10.8.0.18,custom.example.com"}
        self.enterContext(patch.object(dev, "parse_env_file", return_value=env))
        self.enterContext(patch.object(dev, "get_sakura_mirror_tunnel", return_value=None))
        self.enterContext(patch.object(dev.console, "print"))
        write = self.enterContext(patch.object(dev, "write_env_key"))
        dev.sync_sans(restart=False, include_link_local=True)
        names = set(write.call_args.args[1].split(","))
        self.assertTrue({"10.8.0.18", "custom.example.com", "169.254.23.9"} <= names)
        self.assertFalse({"10.8.0.17", "10.8.0.19", "10.8.0.20", "10.8.0.21"} & names)

    def test_sync_merges_stable_names_and_only_restarts_on_change(self):
        env = {"MIRROR_TLS_SANS": "custom.example.com,localhost,127.0.0.1"}
        self.enterContext(patch.object(dev, "parse_env_file", return_value=env))
        self.enterContext(patch.object(dev, "get_sakura_mirror_tunnel", return_value={"node_host": "frp.example.com"}))
        self.enterContext(patch.object(dev.console, "print"))
        write = self.enterContext(patch.object(dev, "write_env_key"))
        restart = self.enterContext(patch.object(dev, "_maybe_restart_loaded_service"))
        dev.sync_sans()
        key, names = write.call_args.args
        self.assertEqual(key, "MIRROR_TLS_SANS")
        self.assertEqual(set(names.split(",")), {
            "localhost", "127.0.0.1", "custom.example.com", "frp.example.com",
            "192.168.1.2", "10.0.0.1", "studio-mac.local",
        })
        env[key] = names
        dev.sync_sans()
        write.assert_called_once()
        restart.assert_called_once()
        dev.sync_sans(restart=False, include_link_local=True)
        self.assertIn("169.254.23.9", write.call_args.args[1].split(","))
        restart.assert_called_once()


if __name__ == "__main__":
    unittest.main()
