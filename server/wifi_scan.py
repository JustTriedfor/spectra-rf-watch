"""Wi-Fi scanning backends.

Windows: the native WLAN API (wlanapi.dll) through ctypes. This gives each BSS's
real RSSI in dBm, centre frequency, capability bits and the raw information
elements (IEs) from its last beacon or probe response.

Linux: NetworkManager's nmcli. Gives signal %, channel and security flags only.

Neither backend uses monitor mode, so client devices, probe requests and
deauth frames are not visible. Only access points are reported.
"""
import ctypes
import re
import subprocess
import sys
import threading
import time

SUPPORTED = sys.platform == "win32" or sys.platform.startswith("linux")


class WifiError(Exception):
    def __init__(self, msg, code=None, hint=None):
        super().__init__(msg)
        self.code = code
        self.hint = hint


# ---------------------------------------------------------------- helpers

def freq_to_channel(mhz):
    """Return (channel, band) for a centre frequency in MHz."""
    if 2412 <= mhz <= 2472:
        return (mhz - 2407) // 5, "2.4G"
    if mhz == 2484:
        return 14, "2.4G"
    if 5150 <= mhz <= 5895:
        return (mhz - 5000) // 5, "5G"
    if 5925 <= mhz <= 7125:
        return (mhz - 5950) // 5, "6G"
    return 0, "?"


def _parse_rsn(b):
    """Parse an RSN element body into AKM and pairwise cipher suite numbers."""
    try:
        p = 2 + 4  # version, group cipher
        n = int.from_bytes(b[p:p + 2], "little")
        p += 2
        pairwise = [b[p + 4 * k:p + 4 * k + 4] for k in range(n)]
        p += 4 * n
        m = int.from_bytes(b[p:p + 2], "little")
        p += 2
        akm = [b[p + 4 * k:p + 4 * k + 4] for k in range(m)]
        p += 4 * m
        caps = int.from_bytes(b[p:p + 2], "little") if len(b) >= p + 2 else 0
    except Exception:
        return {"akm": [], "pairwise": [], "caps": 0}
    oui = b"\x00\x0f\xac"
    return {
        "akm": [a[3] for a in akm if len(a) == 4 and a[:3] == oui],
        "pairwise": [c[3] for c in pairwise if len(c) == 4 and c[:3] == oui],
        "caps": caps,
    }


def parse_ies(blob):
    out = {"ssid": None, "rsn": None, "wpa": False, "ht": False, "vht": False, "he": False, "eht": False}
    i = 0
    while i + 2 <= len(blob):
        eid, ln = blob[i], blob[i + 1]
        body = blob[i + 2:i + 2 + ln]
        if len(body) < ln:
            break
        if eid == 0:
            out["ssid"] = body
        elif eid == 48:
            out["rsn"] = _parse_rsn(body)
        elif eid == 221 and body[:4] == b"\x00\x50\xf2\x01":
            out["wpa"] = True
        elif eid == 45:
            out["ht"] = True
        elif eid == 191:
            out["vht"] = True
        elif eid == 255 and body[:1] == b"\x23":
            out["he"] = True
        elif eid == 255 and body[:1] == b"\x6a":
            out["eht"] = True
        i += 2 + ln
    return out


def security_label(privacy, ies):
    rsn = ies.get("rsn")
    if rsn:
        akm = set(rsn["akm"])
        if akm & {1, 3, 5, 11, 12, 13}:
            label = "WPA3-ENT" if akm & {12, 13} else "WPA2-ENT"
        elif akm & {8, 9, 24}:
            label = "WPA2/3" if akm & {2, 4, 6} else "WPA3"
        elif akm & {2, 4, 6}:
            label = "WPA2"
        elif 18 in akm:
            label = "OWE"
        else:
            label = "WPA2"
        if 2 in rsn["pairwise"] and 4 not in rsn["pairwise"]:
            label += " TKIP"
        return label
    if ies.get("wpa"):
        return "WPA"
    if privacy:
        return "WEP"
    return "OPEN"


def standard_label(ies, phy=None):
    if ies.get("eht"):
        return "be"
    if ies.get("he"):
        return "ax"
    if ies.get("vht"):
        return "ac"
    if ies.get("ht"):
        return "n"
    return {4: "a", 5: "b", 6: "g", 7: "n", 8: "ac", 10: "ax", 11: "be"}.get(phy, "")


def _decode_ssid(raw):
    raw = bytes(raw).rstrip(b"\x00")
    if not raw:
        return ""
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("latin-1")


# ---------------------------------------------------------------- Windows

if sys.platform == "win32":
    from ctypes import wintypes

    class GUID(ctypes.Structure):
        _fields_ = [("Data1", wintypes.DWORD), ("Data2", wintypes.WORD),
                    ("Data3", wintypes.WORD), ("Data4", ctypes.c_ubyte * 8)]

    class WLAN_INTERFACE_INFO(ctypes.Structure):
        _fields_ = [("InterfaceGuid", GUID),
                    ("strInterfaceDescription", ctypes.c_wchar * 256),
                    ("isState", ctypes.c_int)]

    class WLAN_INTERFACE_INFO_LIST(ctypes.Structure):
        _fields_ = [("dwNumberOfItems", wintypes.DWORD), ("dwIndex", wintypes.DWORD),
                    ("InterfaceInfo", WLAN_INTERFACE_INFO * 1)]

    class DOT11_SSID(ctypes.Structure):
        _fields_ = [("uSSIDLength", wintypes.ULONG), ("ucSSID", ctypes.c_ubyte * 32)]

    class WLAN_RATE_SET(ctypes.Structure):
        _fields_ = [("uRateSetLength", wintypes.ULONG), ("usRateSet", wintypes.USHORT * 126)]

    class WLAN_BSS_ENTRY(ctypes.Structure):
        _fields_ = [("dot11Ssid", DOT11_SSID), ("uPhyId", wintypes.ULONG),
                    ("dot11Bssid", ctypes.c_ubyte * 6), ("dot11BssType", ctypes.c_int),
                    ("dot11BssPhyType", ctypes.c_int), ("lRssi", wintypes.LONG),
                    ("uLinkQuality", wintypes.ULONG), ("bInRegDomain", ctypes.c_ubyte),
                    ("usBeaconPeriod", wintypes.USHORT), ("ullTimestamp", ctypes.c_ulonglong),
                    ("ullHostTimestamp", ctypes.c_ulonglong), ("usCapabilityInformation", wintypes.USHORT),
                    ("ulChCenterFrequency", wintypes.ULONG), ("wlanRateSet", WLAN_RATE_SET),
                    ("ulIeOffset", wintypes.ULONG), ("ulIeSize", wintypes.ULONG)]

    class WLAN_BSS_LIST(ctypes.Structure):
        _fields_ = [("dwTotalSize", wintypes.DWORD), ("dwNumberOfItems", wintypes.DWORD),
                    ("wlanBssEntries", WLAN_BSS_ENTRY * 1)]

    _api = ctypes.WinDLL("wlanapi.dll")
    _api.WlanOpenHandle.argtypes = [wintypes.DWORD, ctypes.c_void_p, ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(wintypes.HANDLE)]
    _api.WlanOpenHandle.restype = wintypes.DWORD
    _api.WlanEnumInterfaces.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.POINTER(ctypes.POINTER(WLAN_INTERFACE_INFO_LIST))]
    _api.WlanEnumInterfaces.restype = wintypes.DWORD
    _api.WlanScan.argtypes = [wintypes.HANDLE, ctypes.POINTER(GUID), ctypes.POINTER(DOT11_SSID), ctypes.c_void_p, ctypes.c_void_p]
    _api.WlanScan.restype = wintypes.DWORD
    _api.WlanGetNetworkBssList.argtypes = [wintypes.HANDLE, ctypes.POINTER(GUID), ctypes.POINTER(DOT11_SSID),
                                           ctypes.c_int, wintypes.BOOL, ctypes.c_void_p, ctypes.POINTER(ctypes.POINTER(WLAN_BSS_LIST))]
    _api.WlanGetNetworkBssList.restype = wintypes.DWORD
    _api.WlanFreeMemory.argtypes = [ctypes.c_void_p]
    _api.WlanFreeMemory.restype = None

    _STATES = {0: "not ready", 1: "connected", 2: "ad hoc", 3: "disconnecting", 4: "disconnected",
               5: "associating", 6: "discovering", 7: "authenticating"}
    _lock = threading.Lock()
    _handle = None
    _guids = {}

    def _guid_str(g):
        d4 = bytes(g.Data4)
        return "{%08X-%04X-%04X-%s-%s}" % (g.Data1, g.Data2, g.Data3, d4[:2].hex().upper(), d4[2:].hex().upper())

    def _error(rc):
        if rc == 5:
            return WifiError("Windows blocked the Wi-Fi scan (access denied).", rc,
                             "Turn on Location: Settings > Privacy & security > Location. Switch on "
                             "Location services and 'Let desktop apps access your location', then wait a few seconds.")
        if rc == 1062:
            return WifiError("The WLAN AutoConfig service is not running.", rc, "Start the 'WLAN AutoConfig' service in services.msc.")
        if rc in (2, 87, 1168):
            return WifiError("That Wi-Fi interface was not found.", rc, "Pick another interface.")
        if rc == 21:
            return WifiError("The Wi-Fi adapter is not ready.", rc, "Switch Wi-Fi on and turn off airplane mode.")
        return WifiError("WLAN API error %d." % rc, rc)

    def _open():
        global _handle
        if _handle is None:
            neg = wintypes.DWORD()
            h = wintypes.HANDLE()
            rc = _api.WlanOpenHandle(2, None, ctypes.byref(neg), ctypes.byref(h))
            if rc:
                raise _error(rc)
            _handle = h
        return _handle

    def _win_interfaces():
        with _lock:
            h = _open()
            p = ctypes.POINTER(WLAN_INTERFACE_INFO_LIST)()
            rc = _api.WlanEnumInterfaces(h, None, ctypes.byref(p))
            if rc:
                raise _error(rc)
            try:
                n = p.contents.dwNumberOfItems
                arr = (WLAN_INTERFACE_INFO * n).from_address(ctypes.addressof(p.contents.InterfaceInfo))
                out = []
                for info in arr:
                    g = GUID()
                    ctypes.memmove(ctypes.byref(g), ctypes.byref(info.InterfaceGuid), ctypes.sizeof(GUID))
                    gid = _guid_str(g)
                    _guids[gid] = g
                    out.append({"id": gid, "name": info.strInterfaceDescription,
                                "state": _STATES.get(info.isState, str(info.isState))})
                return out
            finally:
                _api.WlanFreeMemory(p)

    def _win_scan(iface_id, wait):
        if iface_id not in _guids:
            _win_interfaces()
        if iface_id not in _guids:
            raise _error(2)
        g = _guids[iface_id]
        h = _open()
        with _lock:
            rc = _api.WlanScan(h, ctypes.byref(g), None, None, None)
        if rc == 0:
            time.sleep(wait)
        elif rc not in (5,):
            raise _error(rc)
        with _lock:
            p = ctypes.POINTER(WLAN_BSS_LIST)()
            rc = _api.WlanGetNetworkBssList(h, ctypes.byref(g), None, 3, False, None, ctypes.byref(p))
            if rc:
                raise _error(rc)
            try:
                n = p.contents.dwNumberOfItems
                entries = (WLAN_BSS_ENTRY * n).from_address(ctypes.addressof(p.contents.wlanBssEntries))
                out = []
                for e in entries:
                    ies = ctypes.string_at(ctypes.addressof(e) + e.ulIeOffset, e.ulIeSize) if e.ulIeSize else b""
                    info = parse_ies(ies)
                    mhz = e.ulChCenterFrequency // 1000
                    ch, band = freq_to_channel(mhz)
                    privacy = bool(e.usCapabilityInformation & 0x10)
                    out.append({
                        "bssid": ":".join("%02X" % b for b in e.dot11Bssid),
                        "ssid": _decode_ssid(e.dot11Ssid.ucSSID[:e.dot11Ssid.uSSIDLength]),
                        "rssi": int(e.lRssi),
                        "quality": int(e.uLinkQuality),
                        "freq": mhz,
                        "ch": ch,
                        "band": band,
                        "sec": security_label(privacy, info),
                        "std": standard_label(info, e.dot11BssPhyType),
                        "beacon_ms": round(e.usBeaconPeriod * 1.024),
                        "ies": ies,
                    })
                return out
            finally:
                _api.WlanFreeMemory(p)


# ---------------------------------------------------------------- Linux

def _nmcli(args, timeout=25):
    try:
        r = subprocess.run(["nmcli"] + args, capture_output=True, text=True, timeout=timeout)
    except FileNotFoundError:
        raise WifiError("nmcli was not found.", hint="Install NetworkManager, or run the sensor on Windows.")
    except subprocess.TimeoutExpired:
        raise WifiError("nmcli timed out.")
    if r.returncode:
        raise WifiError("nmcli failed: " + (r.stderr.strip() or "exit %d" % r.returncode))
    return r.stdout


def _split(line):
    return [p.replace("\\:", ":").replace("\\\\", "\\") for p in re.split(r"(?<!\\):", line)]


def _linux_interfaces():
    out = []
    for line in _nmcli(["-t", "-f", "DEVICE,TYPE,STATE", "device"]).splitlines():
        f = _split(line)
        if len(f) >= 3 and f[1] == "wifi":
            out.append({"id": f[0], "name": f[0], "state": f[2]})
    return out


def _linux_scan(iface_id, wait):
    text = _nmcli(["-t", "-e", "yes", "-f", "BSSID,SSID,FREQ,SIGNAL,SECURITY",
                   "device", "wifi", "list", "ifname", iface_id, "--rescan", "yes"])
    out = []
    for line in text.splitlines():
        f = _split(line)
        if len(f) < 5:
            continue
        bssid, ssid, freq, signal, sec = f[:5]
        mhz = int(re.sub(r"\D", "", freq) or 0)
        ch, band = freq_to_channel(mhz)
        pct = int(signal or 0)
        sec = sec.strip()
        label = "OPEN" if not sec or sec == "--" else ("WPA3" if "WPA3" in sec else "WPA2" if "WPA2" in sec else "WPA" if "WPA" in sec else "WEP" if "WEP" in sec else sec)
        out.append({"bssid": bssid.upper(), "ssid": ssid, "rssi": round(pct / 2 - 100), "quality": pct,
                    "freq": mhz, "ch": ch, "band": band, "sec": label, "std": "", "beacon_ms": None, "ies": b""})
    return out


# ---------------------------------------------------------------- public API

def list_interfaces():
    if sys.platform == "win32":
        return _win_interfaces()
    if sys.platform.startswith("linux"):
        return _linux_interfaces()
    raise WifiError("Wi-Fi scanning is not supported on this platform.", hint="Run the sensor on Windows or Linux.")


def scan(iface_id, wait=3.5):
    """Trigger a scan on the interface and return a list of BSS records."""
    if sys.platform == "win32":
        return _win_scan(iface_id, wait)
    if sys.platform.startswith("linux"):
        return _linux_scan(iface_id, wait)
    raise WifiError("Wi-Fi scanning is not supported on this platform.")
