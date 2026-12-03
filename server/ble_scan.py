"""Bluetooth LE scanning with bleak, plus advert parsing.

Each advert is turned into a small record: address, name, RSSI, vendor (from
the manufacturer company ID), a device-type guess and, where the advert
matches a known tracker format, the tracker type.
"""
import asyncio
import glob
import os
import re
import subprocess
import sys
import threading

try:
    from bleak import BleakScanner
    HAVE_BLEAK = True
    IMPORT_ERROR = None
except Exception as exc:  # bleak missing or broken
    BleakScanner = None
    HAVE_BLEAK = False
    IMPORT_ERROR = str(exc)

BASE = "-0000-1000-8000-00805f9b34fb"

COMPANIES = {
    0x004C: "Apple", 0x0006: "Microsoft", 0x0075: "Samsung", 0x00E0: "Google", 0x0087: "Garmin",
    0x012D: "Sony", 0x009E: "Bose", 0x01DA: "Logitech", 0x038F: "Xiaomi", 0x0157: "Huami",
    0x027D: "Huawei", 0x0059: "Nordic Semi", 0x000D: "Texas Instruments", 0x0002: "Intel",
    0x000F: "Broadcom", 0x000A: "Qualcomm", 0x0171: "Amazon", 0x02E5: "Espressif", 0x0499: "Ruuvi",
    0x0046: "MediaTek", 0x005D: "Realtek", 0x0131: "Cypress", 0x0030: "STMicro",
}

APPLE_TYPES = {0x02: "BEACON", 0x05: "PHONE", 0x07: "AUDIO", 0x09: "TV", 0x0C: "PHONE",
               0x0F: "PHONE", 0x10: "PHONE"}

SERVICE_KINDS = {0x180D: "WATCH", 0x1812: "HID", 0x181A: "SENSOR", 0x1809: "SENSOR", 0x181B: "SENSOR",
                 0x181D: "SENSOR", 0x1826: "SENSOR", 0xFE2C: "AUDIO", 0x184E: "AUDIO", 0x1844: "AUDIO"}

NAME_KINDS = [
    (r"watch|band|fit|ring|garmin|amazfit", "WATCH"),
    (r"bud|pod|ear|headphone|headset|speaker|anc|edifier|jbl|sony wh|wf-|tw\d|soundcore|nakamichi|lenyes|motif", "AUDIO"),
    (r"mouse|keyboard|keys|mx |m\d{3}|logi|controller|gamepad", "HID"),
    (r"\btv\b|bravia|roku|chromecast|fire ?tv", "TV"),
    (r"iphone|galaxy|pixel|phone|redmi|oneplus", "PHONE"),
    (r"macbook|laptop|desktop|-pc\b|surface|thinkpad", "PC"),
    (r"lock", "LOCK"),
    (r"bulb|light|lamp|hue|led", "LIGHT"),
    (r"therm|scale|sensor|temp|humid|oximeter|pulse", "SENSOR"),
    (r"beacon", "BEACON"),
]


def u16(uuid):
    u = str(uuid).lower()
    if u.startswith("0000") and u.endswith(BASE):
        return int(u[4:8], 16)
    return None


def classify(name, mfr, uuids, sdata):
    """Return (kind, tracker, vendor)."""
    kind, tracker, vendor = "UNKNOWN", None, None
    for cid in mfr:
        vendor = COMPANIES.get(cid, "0x%04X" % cid)
    apple = mfr.get(0x004C)
    if apple:
        t = apple[0]
        if t == 0x12:
            kind = "TRACKER"
            tracker = "Find My (separated)" if len(apple) > 1 and apple[1] >= 0x19 else "Find My (near owner)"
        else:
            kind = APPLE_TYPES.get(t, kind)
    s16 = set(filter(None, (u16(u) for u in uuids))) | set(filter(None, (u16(u) for u in sdata)))
    if s16 & {0xFEED, 0xFEEC}:
        kind, tracker = "TRACKER", "Tile"
    if s16 & {0xFD5A, 0xFD59}:
        kind, tracker = "TRACKER", "Samsung SmartTag"
    if 0xFE33 in s16:
        kind, tracker = "TRACKER", "Chipolo"
    for u, d in sdata.items():
        if u16(u) == 0xFEAA:
            if d[:1] in (b"\x40", b"\x41"):
                kind, tracker = "TRACKER", "Find My Device (Google)"
            elif kind == "UNKNOWN":
                kind = "BEACON"
    if kind == "UNKNOWN":
        for s in s16:
            if s in SERVICE_KINDS:
                kind = SERVICE_KINDS[s]
                break
    if kind == "UNKNOWN" and 0x0006 in mfr:
        kind = "PC"
    if kind in ("UNKNOWN", "PHONE") and name:
        low = name.lower()
        for pat, k in NAME_KINDS:
            if re.search(pat, low):
                kind = k
                break
    return kind, tracker, vendor


def build_adv(name, tx, uuids, sdata, mfr):
    """Rebuild advertisement AD structures from the fields bleak parsed."""
    out = bytearray()
    if name:
        nb = name.encode("utf-8")[:29]
        out += bytes([len(nb) + 1, 0x09]) + nb
    if tx is not None:
        out += bytes([2, 0x0A, tx & 0xFF])
    short = [u16(u) for u in uuids if u16(u) is not None]
    if short:
        body = b"".join(s.to_bytes(2, "little") for s in short[:8])
        out += bytes([len(body) + 1, 0x03]) + body
    for u, d in sdata.items():
        s = u16(u)
        if s is not None:
            d = bytes(d[:26])
            out += bytes([len(d) + 3, 0x16]) + s.to_bytes(2, "little") + d
    for cid, d in mfr.items():
        d = bytes(d[:26])
        out += bytes([len(d) + 3, 0xFF]) + int(cid).to_bytes(2, "little") + d
    return bytes(out)


def _address_random(device):
    det = getattr(device, "details", None)
    for obj in (getattr(det, "adv", None), getattr(det, "scan", None)):
        t = getattr(obj, "bluetooth_address_type", None) if obj is not None else None
        if t is not None:
            try:
                return int(t) == 1
            except (TypeError, ValueError):
                return None
    if isinstance(det, dict):
        at = det.get("props", {}).get("AddressType")
        if at:
            return at == "random"
    return None


_radio_name = None


def _windows_radio_name():
    global _radio_name
    if _radio_name is not None:
        return _radio_name
    _radio_name = ""
    try:
        r = subprocess.run(
            ["powershell", "-NoProfile", "-Command",
             "Get-PnpDevice -Class Bluetooth -PresentOnly -Status OK | Select-Object -ExpandProperty FriendlyName"],
            capture_output=True, text=True, timeout=8, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        skip = re.compile(r"enumerator|rfcomm|service|profile|transport|device \(|generic|avrcp|gatt", re.I)
        for line in r.stdout.splitlines():
            line = line.strip()
            if "bluetooth" in line.lower() and not skip.search(line):
                _radio_name = line
                break
    except Exception:
        pass
    return _radio_name


def list_adapters():
    if sys.platform.startswith("linux"):
        return [{"id": os.path.basename(p), "name": os.path.basename(p)} for p in sorted(glob.glob("/sys/class/bluetooth/hci*"))]
    if sys.platform == "win32":
        name = _windows_radio_name() or "Default Bluetooth radio"
        return [{"id": "default", "name": name + " (system default)"}]
    return [{"id": "default", "name": "Default Bluetooth radio"}]


class BleScanner:
    """Runs a bleak scanner on its own asyncio loop in a background thread."""

    def __init__(self, on_advert, on_state):
        self.on_advert = on_advert
        self.on_state = on_state
        self._thread = None
        self._loop = None
        self._stop = None

    def start(self, adapter):
        self.stop()
        if not HAVE_BLEAK:
            self.on_state("error", "bleak is not installed.", "Run: pip install -r server/requirements.txt")
            return
        self._thread = threading.Thread(target=self._run, args=(adapter,), daemon=True, name="ble-scan")
        self._thread.start()

    def stop(self):
        loop, ev, th = self._loop, self._stop, self._thread
        if loop and ev and loop.is_running():
            loop.call_soon_threadsafe(ev.set)
        if th and th.is_alive():
            th.join(timeout=6)
        self._thread = self._loop = self._stop = None

    def _run(self, adapter):
        loop = asyncio.new_event_loop()
        self._loop = loop
        try:
            loop.run_until_complete(self._main(adapter))
        finally:
            loop.close()

    async def _main(self, adapter):
        self._stop = asyncio.Event()
        kwargs = {}
        if adapter and adapter != "default" and sys.platform.startswith("linux"):
            kwargs["adapter"] = adapter
        self.on_state("starting", None, None)
        try:
            async with BleakScanner(detection_callback=self._callback, **kwargs):
                self.on_state("ok", None, None)
                await self._stop.wait()
            self.on_state("off", None, None)
        except Exception as exc:
            hint = "Check that Bluetooth is switched on." if "radio" in str(exc).lower() or "not" in str(exc).lower() else None
            self.on_state("error", "Bluetooth scan failed: %s" % exc, hint)

    def _callback(self, device, adv):
        try:
            mfr = {int(k): bytes(v) for k, v in (adv.manufacturer_data or {}).items()}
            sdata = {str(k): bytes(v) for k, v in (adv.service_data or {}).items()}
            uuids = [str(u) for u in (adv.service_uuids or [])]
            name = adv.local_name or getattr(device, "name", None) or ""
            if name and re.fullmatch(r"([0-9A-F]{2}[-:]){5}[0-9A-F]{2}", name, re.I):
                name = ""  # Windows sometimes reports the address as the name
            kind, tracker, vendor = classify(name, mfr, uuids, sdata)
            self.on_advert({
                "address": device.address.upper(),
                "name": name,
                "rssi": int(adv.rssi),
                "tx": adv.tx_power,
                "kind": kind,
                "tracker": tracker,
                "vendor": vendor,
                "company": ["0x%04X" % c for c in mfr],
                "uuids": sorted({"%04X" % s for s in (u16(u) for u in list(uuids) + list(sdata)) if s is not None}),
                "random": _address_random(device),
                "adv": build_adv(name, adv.tx_power, uuids, sdata, mfr),
            })
        except Exception:
            pass
