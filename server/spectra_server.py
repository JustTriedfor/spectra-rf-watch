#!/usr/bin/env python3
"""SPECTRA local sensor.

Scans Wi-Fi and Bluetooth LE on this machine, listens to USB serial devices
(LoRa boards, GNSS receivers, IMUs...) and serves the dashboard with a
small JSON API. Nothing is written to disk unless you ask for it with --record
and, by default, the server only listens on 127.0.0.1.

    python server/spectra_server.py            # then open http://127.0.0.1:8787
    python server/spectra_server.py --port 9000 --no-ble
"""
import argparse
import collections
import json
import os
import sys
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

import ble_scan  # noqa: E402
import wifi_scan  # noqa: E402
from hw import presets as hw_presets  # noqa: E402
from hw.manager import HwManager  # noqa: E402
from hw.protocols import to_json  # noqa: E402
from hw.recording import read_header  # noqa: E402

SERVED = {"index.html", "assets", "dist", "docs"}  # the only parts of the project folder a browser can ask for
PRUNE_AFTER = 15 * 60  # forget devices not seen for this many seconds


class Hub:
    """Holds the device registry, the event log and the scanner settings."""

    def __init__(self):
        self.lock = threading.RLock()
        self.devices = {}
        self.logs = collections.deque(maxlen=400)
        self.seq = 0
        self.config = {"wifi_iface": None, "ble_adapter": None, "wifi_interval": 6}
        self.wifi = {"state": "off", "error": None, "hint": None, "last_scan": None, "scan_s": None, "count": 0}
        self.ble = {"state": "off", "error": None, "hint": None}
        self.adv_times = collections.deque(maxlen=20000)
        self.kick = threading.Event()
        self.ble_scanner = ble_scan.BleScanner(self.on_advert, self.on_ble_state)
        self._missing = {}
        self._last_wifi_error = None
        self._iface_names = {}

    # -------------------------------------------------------------- logging
    def log(self, tag, msg, kind="event", out=None):
        with self.lock:
            self.seq += 1
            self.logs.append({"seq": self.seq, "t": time.time(), "kind": kind, "tag": tag, "msg": msg, "out": out or []})

    # -------------------------------------------------------------- Wi-Fi
    def ingest_wifi(self, recs, scan_s):
        now = time.time()
        seen, new, gone = set(), 0, 0
        with self.lock:
            for r in recs:
                did = "w:" + r["bssid"]
                seen.add(did)
                d = self.devices.get(did)
                if d is None:
                    d = {"id": did, "proto": "WLAN", "first": now, "count": 0}
                    self.devices[did] = d
                    new += 1
                    self.log("wlan", "new bss  ch%3d %s %s %s %d" % (r["ch"], r["bssid"], r["ssid"] or "<hidden>", r["sec"], r["rssi"]))
                ies = r.pop("ies", b"")
                d.update(r)
                d["last"] = now
                d["count"] += 1
                d["_raw"] = ies
                self._missing.pop(did, None)
            for did, d in list(self.devices.items()):
                if d["proto"] != "WLAN" or did in seen:
                    continue
                m = self._missing.get(did, 0) + 1
                self._missing[did] = m
                if m == 3:
                    gone += 1
                    self.log("wlan", "lost bss %s %s" % (d["bssid"], d.get("ssid") or "<hidden>"))
            self.wifi.update(state="ok", error=None, hint=None, last_scan=now, scan_s=round(scan_s, 2), count=len(recs))
            self._last_wifi_error = None
            strongest = max(recs, key=lambda r: r["rssi"]) if recs else None
            out = ["%d BSS in %.1f s, %d new, %d gone" % (len(recs), scan_s, new, gone)]
            if strongest:
                out.append("strongest %s %s ch %d %d dBm" % (strongest["ssid"] or "<hidden>", strongest["bssid"], strongest["ch"], strongest["rssi"]))
            name = self._iface_names.get(self.config["wifi_iface"], self.config["wifi_iface"])
            self.log("sys", 'wlan scan --iface "%s"' % name, kind="shell", out=out)

    def wifi_error(self, err):
        with self.lock:
            self.wifi.update(state="error", error=str(err), hint=getattr(err, "hint", None))
            if str(err) != self._last_wifi_error:
                self._last_wifi_error = str(err)
                self.log("ids", "wifi: %s" % err)
                self.log("sys", "wlan scan", kind="shell", out=["error: %s" % err] + ([err.hint] if getattr(err, "hint", None) else []))

    # -------------------------------------------------------------- BLE
    def on_ble_state(self, state, error, hint):
        with self.lock:
            prev = self.ble.get("state")
            self.ble.update(state=state, error=error, hint=hint)
            if state != prev:
                if state == "ok":
                    self.log("sys", "ble scanner running")
                elif state == "error":
                    self.log("ids", error or "ble error")

    def on_advert(self, a):
        now = time.time()
        with self.lock:
            self.adv_times.append(now)
            did = "b:" + a["address"]
            d = self.devices.get(did)
            raw = a.pop("adv", b"")
            if d is None:
                d = {"id": did, "proto": "BLE", "first": now, "count": 0}
                self.devices[did] = d
                self.log("ble", "new      %s %s %s %d" % (a["address"], a["name"] or "(no name)", a["kind"].lower(), a["rssi"]))
                if a["tracker"]:
                    self.log("ids", "tracker  %s %s" % (a["address"], a["tracker"]))
            else:
                if a["tracker"] and not d.get("tracker"):
                    self.log("ids", "tracker  %s %s" % (a["address"], a["tracker"]))
                # Adverts and scan responses carry different fields; keep what we learned.
                for k in ("name", "vendor", "tracker", "tx", "random"):
                    if not a.get(k) and d.get(k):
                        a[k] = d[k]
                if a["kind"] == "UNKNOWN" and d.get("kind") not in (None, "UNKNOWN"):
                    a["kind"] = d["kind"]
                a["uuids"] = sorted(set(a["uuids"]) | set(d.get("uuids", [])))
                a["company"] = sorted(set(a["company"]) | set(d.get("company", [])))
            d.update(a)
            d["last"] = now
            d["count"] += 1
            if raw and len(raw) >= len(d.get("_raw", b"")):
                d["_raw"] = raw

    def adv_rate(self, now):
        return sum(1 for t in self.adv_times if now - t <= 5) / 5.0

    # -------------------------------------------------------------- API views
    def public_config(self):
        return dict(self.config)

    def interfaces(self):
        w = {"supported": wifi_scan.SUPPORTED, "interfaces": [], "error": None, "hint": None}
        try:
            w["interfaces"] = wifi_scan.list_interfaces()
            self._iface_names = {i["id"]: i["name"] for i in w["interfaces"]}
        except wifi_scan.WifiError as e:
            w["error"], w["hint"] = str(e), e.hint
        b = {"supported": ble_scan.HAVE_BLEAK, "adapters": [], "error": None}
        if ble_scan.HAVE_BLEAK:
            b["adapters"] = ble_scan.list_adapters()
        else:
            b["error"] = "bleak is not installed. Run: pip install -r server/requirements.txt"
        with self.lock:
            return {"platform": sys.platform, "wifi": w, "ble": b, "config": self.public_config()}

    def state(self, since):
        now = time.time()
        with self.lock:
            if since > self.seq:
                since = 0
            devices = [{k: v for k, v in d.items() if not k.startswith("_")} for d in self.devices.values()]
            logs = [entry for entry in self.logs if entry["seq"] > since]
            return {"now": now, "seq": self.seq, "config": self.public_config(), "wifi": dict(self.wifi),
                    "ble": dict(self.ble), "adv_rate": round(self.adv_rate(now), 1), "devices": devices, "logs": logs}

    def raw(self, did):
        with self.lock:
            d = self.devices.get(did)
            if not d:
                return None
            return {"id": did, "proto": d["proto"], "hex": d.get("_raw", b"").hex()}

    def set_config(self, body):
        restart_ble = False
        with self.lock:
            if "wifi_iface" in body:
                v = body["wifi_iface"] or None
                if v is not None:
                    try:
                        ids = [i["id"] for i in wifi_scan.list_interfaces()]
                    except wifi_scan.WifiError:
                        ids = []
                    if v not in ids:
                        raise ValueError("unknown Wi-Fi interface")
                self.config["wifi_iface"] = v
                if v is None:
                    self.wifi.update(state="off", error=None, hint=None, count=0)
            if "ble_adapter" in body:
                v = body["ble_adapter"] or None
                if v is not None and v not in [a["id"] for a in ble_scan.list_adapters()]:
                    raise ValueError("unknown Bluetooth adapter")
                if v != self.config["ble_adapter"]:
                    self.config["ble_adapter"] = v
                    restart_ble = True
            if "wifi_interval" in body:
                self.config["wifi_interval"] = max(3, min(60, int(body["wifi_interval"])))
            cfg = self.public_config()
        if restart_ble:
            self.restart_ble()
        self.kick.set()
        self.log("sys", "config wifi=%s ble=%s every %ss" % (
            self._iface_names.get(cfg["wifi_iface"], cfg["wifi_iface"]) or "off", cfg["ble_adapter"] or "off", cfg["wifi_interval"]))
        return cfg

    def restart_ble(self):
        self.ble_scanner.stop()
        adapter = self.config["ble_adapter"]
        if adapter:
            self.ble_scanner.start(adapter)
        else:
            self.on_ble_state("off", None, None)

    def prune(self):
        now = time.time()
        with self.lock:
            for did in [k for k, d in self.devices.items() if now - d.get("last", now) > PRUNE_AFTER]:
                del self.devices[did]
                self._missing.pop(did, None)


def wifi_loop(hub):
    while True:
        hub.kick.clear()
        with hub.lock:
            iface, interval = hub.config["wifi_iface"], hub.config["wifi_interval"]
        if not iface:
            hub.kick.wait(1.0)
            continue
        t0 = time.time()
        with hub.lock:
            if hub.wifi["state"] != "error":
                hub.wifi["state"] = "scanning"
        try:
            recs = wifi_scan.scan(iface)
            if hub.config["wifi_iface"] == iface:  # drop results if the interface changed mid-scan
                hub.ingest_wifi(recs, time.time() - t0)
        except wifi_scan.WifiError as e:
            if hub.config["wifi_iface"] == iface:
                hub.wifi_error(e)
        except Exception as e:  # keep the loop alive
            if hub.config["wifi_iface"] == iface:
                hub.wifi_error(wifi_scan.WifiError("Wi-Fi scan failed: %s" % e))
        hub.kick.wait(max(0.5, interval - (time.time() - t0)))


def housekeeping(hub):
    last_summary = time.time()
    while True:
        time.sleep(1)
        hub.prune()
        now = time.time()
        if now - last_summary >= 15 and hub.ble.get("state") == "ok":
            last_summary = now
            with hub.lock:
                n = sum(1 for d in hub.devices.values() if d["proto"] == "BLE" and now - d["last"] < 60)
                trackers = sum(1 for d in hub.devices.values() if d["proto"] == "BLE" and d.get("tracker") and now - d["last"] < 60)
                rate = hub.adv_rate(now)
            hub.log("sys", "ble scan --summary", kind="shell",
                    out=["%d devices heard in the last 60 s, %d trackers" % (n, trackers), "%.1f adverts/s" % rate])


class Handler(SimpleHTTPRequestHandler):
    hub = None
    hw = None
    allowed_hosts = None  # None disables the Host check

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def log_message(self, fmt, *args):
        pass

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def _host_ok(self):
        if self.allowed_hosts is None:
            return True
        return (self.headers.get("Host") or "").lower() in self.allowed_hosts

    def _json(self, obj, code=200):
        data = to_json(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if not self._host_ok():
            return self._json({"error": "host not allowed"}, 403)
        u = urlparse(self.path)
        if u.path == "/api/interfaces":
            return self._json(self.hub.interfaces())
        if u.path == "/api/state":
            try:
                since = int(parse_qs(u.query).get("since", ["0"])[0] or 0)
            except ValueError:
                since = 0
            return self._json(self.hub.state(since))
        if u.path == "/api/hw":
            try:
                since = int(parse_qs(u.query).get("since", ["0"])[0] or 0)
            except ValueError:
                since = 0
            return self._json(self.hw.snapshot(since))
        if u.path == "/api/hw/presets":
            return self._json(hw_presets.public_presets())
        if u.path == "/api/raw":
            r = self.hub.raw(parse_qs(u.query).get("id", [""])[0])
            return self._json(r) if r else self._json({"error": "not found"}, 404)
        if u.path.startswith("/api/"):
            return self._json({"error": "not found"}, 404)
        if not self._served():
            return self.send_error(404)
        return super().do_GET()

    def do_HEAD(self):
        if not self._host_ok() or not self._served():
            return self.send_error(404)
        return super().do_HEAD()

    def _served(self):
        # look at the file the path leads to: the same file can be asked for in many spellings
        try:
            rel = os.path.relpath(self.translate_path(self.path), ROOT).replace(os.sep, "/")
        except ValueError:  # Windows device names such as "nul" are on no drive
            return False
        return rel == "." or (rel.split("/")[0] in SERVED and "/." not in rel)

    def do_POST(self):
        if not self._host_ok():
            return self._json({"error": "host not allowed"}, 403)
        path = urlparse(self.path).path
        if path not in ("/api/config", "/api/hw"):
            return self._json({"error": "not found"}, 404)
        if not (self.headers.get("Content-Type") or "").startswith("application/json"):
            return self._json({"error": "send application/json"}, 415)
        length = int(self.headers.get("Content-Length") or 0)
        if length > 4096:
            return self._json({"error": "too large"}, 413)
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
            if not isinstance(body, dict):
                raise ValueError("send a JSON object")
            if path == "/api/hw":
                return self._json(self.hw.command(body))
            return self._json(self.hub.set_config(body))
        except (ValueError, TypeError) as e:
            return self._json({"error": str(e)}, 400)


def main():
    ap = argparse.ArgumentParser(description="SPECTRA local Wi-Fi and BLE sensor")
    ap.add_argument("--host", default="127.0.0.1", help="address to listen on (default 127.0.0.1)")
    ap.add_argument("--port", type=int, default=8787)
    ap.add_argument("--no-wifi", action="store_true", help="start with Wi-Fi scanning off")
    ap.add_argument("--no-ble", action="store_true", help="start with Bluetooth scanning off")
    ap.add_argument("--no-serial", action="store_true", help="do not look for USB serial devices")
    ap.add_argument("--serial-skip", default="", help="comma-separated ports to leave alone, e.g. COM5,COM7")
    ap.add_argument("--serial-only", default="", help="comma-separated ports to use, ignoring all others")
    ap.add_argument("--esp-sdr", default="", metavar="PORTS", help="comma-separated ports with an ESP32 running ESP-SDR, for a real 2.4 GHz spectrum")
    ap.add_argument("--demo-device", action="store_true", help="add a virtual board that shows every panel preset")
    ap.add_argument("--demo-gps", action="store_true", help="add a virtual Heltec V4 running gps-lab")
    ap.add_argument("--record", metavar="FOLDER", help="save what each USB device sends to a file in this folder")
    ap.add_argument("--replay", metavar="FILE", action="append", default=[], help="play a recording back as if its board were connected; can be repeated")
    args = ap.parse_args()
    try:
        if args.record:
            args.record = os.path.abspath(args.record)
            os.makedirs(args.record, exist_ok=True)
        for path in args.replay:
            read_header(path)
    except (OSError, ValueError) as e:
        ap.error(str(e))

    hub = Hub()
    info = hub.interfaces()
    if not args.no_wifi and info["wifi"]["interfaces"]:
        hub.config["wifi_iface"] = info["wifi"]["interfaces"][0]["id"]
    if not args.no_ble and info["ble"]["adapters"]:
        hub.config["ble_adapter"] = info["ble"]["adapters"][0]["id"]
        hub.ble_scanner.start(hub.config["ble_adapter"])
    elif info["ble"]["error"]:
        hub.on_ble_state("error", info["ble"]["error"], None)

    split = lambda v: [x.strip() for x in v.split(",") if x.strip()]  # noqa: E731
    hw = HwManager(hub.log, enabled=not args.no_serial, skip=split(args.serial_skip), only=split(args.serial_only), demo=args.demo_device,
                   demo_gps=args.demo_gps, record=args.record, replay=args.replay, esp_sdr=split(args.esp_sdr))
    hw.start()

    threading.Thread(target=wifi_loop, args=(hub,), daemon=True, name="wifi-scan").start()
    threading.Thread(target=housekeeping, args=(hub,), daemon=True, name="housekeeping").start()

    Handler.hub = hub
    Handler.hw = hw
    if args.host in ("127.0.0.1", "localhost", "::1"):
        Handler.allowed_hosts = {"127.0.0.1:%d" % args.port, "localhost:%d" % args.port, "[::1]:%d" % args.port}
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.daemon_threads = True
    shown = "127.0.0.1" if args.host in ("0.0.0.0", "::") else args.host
    print("SPECTRA sensor running at http://%s:%d" % (shown, args.port))
    print("  Wi-Fi: %s" % (hub._iface_names.get(hub.config["wifi_iface"]) or info["wifi"]["error"] or "off"))
    print("  BLE:   %s" % (hub.config["ble_adapter"] or info["ble"]["error"] or "off"))
    print("  USB:   %s" % ("off" if args.no_serial else "watching serial ports" if hw.enabled else "pyserial not installed"))
    if args.record:
        print("  Recording USB devices to %s (positions included, if a board sends them)" % args.record)
    if args.host not in ("127.0.0.1", "localhost", "::1"):
        print("  Warning: listening on %s exposes nearby device data to your network." % args.host)
    print("Press Ctrl+C to stop.")
    hub.log("sys", "sensor started on %s:%d" % (shown, args.port))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        hub.ble_scanner.stop()
        server.server_close()


if __name__ == "__main__":
    main()
