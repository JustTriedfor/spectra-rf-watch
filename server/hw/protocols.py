"""Stream parsers ("protocol presets") for serial devices.

Every line a device prints is offered to these parsers in order. The first one
that accepts it turns it into sensor values and events. One device can speak
several at once, for example NMEA from a GPS plus JSON from an IMU.

Sensor types (each has a panel preset in assets/js/hw.js):
  rf_sweep  RSSI sweep across a band (spectrum + waterfall)
  lora_rx   received LoRa packets with RSSI / SNR
  gps       GNSS fix, position and satellites
  imu       accelerometer, gyroscope, magnetometer, attitude
  env       temperature, humidity, pressure, light, gas
  air       CO2, VOC, particulates
  power     battery voltage, charge, current
  swr       antenna SWR estimate (swr, loss_db, rl_db, ref_dbm, base_dbm)
  mesh      Meshtastic node
  generic   any other numbers

The open format for your own firmware is JSON lines, described in
docs/device-protocol.md.
"""
import json
import math
import re
import time


class Sensor:
    def __init__(self, sid, stype, label, source):
        self.id, self.type, self.label, self.source = sid, stype, label, source
        self.values = {}
        self.t = 0.0
        self.count = 0
        self._last_emit = 0.0

    def public(self):
        return {"id": self.id, "type": self.type, "label": self.label, "source": self.source,
                "values": self.values, "t": self.t, "count": self.count}


# ------------------------------------------------------------- failed readings
# Sensors print NaN when a read fails. NaN and Infinity are not valid JSON, so one
# of them would make the browser reject the whole update. A failed reading becomes
# None instead, which the dashboard shows as a dash.
def finite(obj):
    """A copy of obj with every NaN and Infinity in it replaced by None."""
    if isinstance(obj, float):
        return obj if math.isfinite(obj) else None
    if isinstance(obj, dict):
        return {k: finite(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [finite(v) for v in obj]
    return obj


def to_json(obj):
    """Compact JSON that a browser can always parse."""
    try:
        return json.dumps(obj, separators=(",", ":"), allow_nan=False)
    except ValueError:
        return json.dumps(finite(obj), separators=(",", ":"), allow_nan=False)


# ----------------------------------------------------------------- NMEA 0183
TALKERS = {"GP": "GPS", "GL": "GLONASS", "GA": "Galileo", "GB": "BeiDou", "BD": "BeiDou",
           "GQ": "QZSS", "GI": "NavIC", "GN": "Multi"}
NMEA_RE = re.compile(r"^\$([A-Z]{2})([A-Z]{3}),(.*?)(?:\*([0-9A-Fa-f]{2}))?\s*$")


def _f(s):
    try:
        x = float(s) if s not in ("", None) else None
    except ValueError:
        return None
    return x if x is None or math.isfinite(x) else None


def _i(s):
    """A whole number from an NMEA field; 0 when it is empty or damaged."""
    try:
        return int(s or 0)
    except ValueError:
        return 0


def _latlon(v, hemi, deg_digits):
    if not v or not hemi:
        return None
    try:
        d = float(v[:deg_digits]) + float(v[deg_digits:]) / 60.0
    except ValueError:
        return None
    if not math.isfinite(d):
        return None
    return -d if hemi in ("S", "W") else d


class Nmea:
    id, name = "nmea", "NMEA 0183 (GNSS)"

    def __init__(self):
        self.gsv = {}        # talker -> list being assembled
        self.sats = {}       # talker -> (time, [sats])
        self.used = {}       # key -> (time, set of prns)
        self.last_fix_emit = 0.0

    def accept(self, line, dev):
        m = NMEA_RE.match(line)
        if not m:
            return False
        talker, kind, body, cs = m.groups()
        if cs is not None:
            calc = 0
            for ch in line[1:line.index("*")]:
                calc ^= ord(ch)
            if calc != int(cs, 16):
                dev.stats["bad_checksum"] = dev.stats.get("bad_checksum", 0) + 1
                return True
        f = body.split(",")
        s = dev.sensor("gps", "gps", "GNSS", self.id)
        v = s.values
        now = time.time()
        if kind == "GGA" and len(f) >= 9:
            v["utc"] = f[0][:6] or v.get("utc")
            lat, lon = _latlon(f[1], f[2], 2), _latlon(f[3], f[4], 3)
            q = _i(f[5])
            v["quality"] = q
            v["sats_used"] = _i(f[6])
            v["hdop"] = _f(f[7])
            v["alt"] = _f(f[8])
            if q > 0 and lat is not None and lon is not None:
                v["lat"], v["lon"] = lat, lon
            v.setdefault("fix", 0)
            if q == 0:
                v["fix"] = 0
            elif v["fix"] < 2:
                v["fix"] = 3 if v.get("alt") is not None else 2
        elif kind == "RMC" and len(f) >= 9:
            v["utc"] = f[0][:6] or v.get("utc")
            v["valid"] = f[1] == "A"
            lat, lon = _latlon(f[2], f[3], 2), _latlon(f[4], f[5], 3)
            if f[1] == "A" and lat is not None and lon is not None:
                v["lat"], v["lon"] = lat, lon
            kn = _f(f[6])
            if kn is not None:
                v["speed_kmh"] = round(kn * 1.852, 2)
            if _f(f[7]) is not None:
                v["course"] = _f(f[7])
            if len(f) > 8 and len(f[8]) == 6:
                v["date"] = "20%s-%s-%s" % (f[8][4:6], f[8][2:4], f[8][0:2])
        elif kind == "VTG" and len(f) >= 7:
            if _f(f[0]) is not None:
                v["course"] = _f(f[0])
            if _f(f[6]) is not None:
                v["speed_kmh"] = _f(f[6])
        elif kind == "GLL" and len(f) >= 6:
            lat, lon = _latlon(f[0], f[1], 2), _latlon(f[2], f[3], 3)
            if f[5] == "A" and lat is not None and lon is not None:
                v["lat"], v["lon"] = lat, lon
        elif kind == "GSA" and len(f) >= 17:
            v["fix"] = int(f[1] or 1) if f[1] in ("1", "2", "3") else v.get("fix", 0)
            if v["fix"] == 1:
                v["fix"] = 0
            prns = {p for p in f[2:14] if p}
            key = talker + (f[17] if len(f) > 17 else "")
            self.used[key] = (now, prns)
            v["pdop"], v["hdop"], v["vdop"] = _f(f[14]), _f(f[15]) or v.get("hdop"), _f(f[16])
        elif kind == "GSV" and len(f) >= 3:
            try:
                total, num = int(f[0]), int(f[1])
            except ValueError:
                return True
            if num == 1:
                self.gsv[talker] = []
            groups = f[3:]
            if len(groups) % 4 == 1:  # NMEA 4.10 signal id at the end
                groups = groups[:-1]
            lst = self.gsv.setdefault(talker, [])
            for i in range(0, len(groups) - 3, 4):
                prn, el, az, snr = groups[i:i + 4]
                if prn:
                    lst.append({"sys": TALKERS.get(talker, talker), "prn": prn, "el": _f(el), "az": _f(az), "snr": _f(snr)})
            if num == total:
                self.sats[talker] = (now, self.gsv.pop(talker, []))
        else:
            return True
        # merge satellites from every constellation heard in the last 10 s
        used = set()
        for t_, prns in self.used.values():
            if now - t_ < 5:
                used |= prns
        sats = []
        for t_, lst in self.sats.values():
            if now - t_ < 10:
                sats.extend(lst)
        for sat in sats:
            sat["used"] = sat["prn"] in used
        v["sats"] = sats
        v["sats_view"] = len(sats)
        dev.touch(s)
        if kind in ("GGA", "RMC") and v.get("lat") is not None and v.get("lon") is not None and now - self.last_fix_emit >= 1:
            self.last_fix_emit = now
            dev.emit(s, "fix", {"lat": v["lat"], "lon": v["lon"], "alt": v.get("alt"), "fix": v.get("fix", 0)})
        return True


# ----------------------------------------------------------------- RSSI sweep
SWEEP_RE = re.compile(r"^S,(\d+),(-?\d+(?:\.\d+)?),(\d+(?:\.\d+)?),(\d+),(.*)$")


def _peak(vals):
    return max((x for x in vals if x is not None), default=None)


class RssiSweep:
    """S,<millis>,<freq MHz>,<step MHz>,<n>,<rssi_1>,...,<rssi_n>"""
    id, name = "rssi_sweep", "RSSI sweep lines (S,...)"

    def accept(self, line, dev):
        m = SWEEP_RE.match(line)
        if not m:
            return False
        ms, f0, step, n, rest = m.groups()
        try:
            # The place in the list is the frequency, so a failed bin stays, as None.
            vals = finite([float(x) for x in rest.split(",") if x != ""])
        except ValueError:
            return True
        n = int(n)
        if n != len(vals) or n == 0:
            return True
        s = dev.sensor("sweep", "rf_sweep", "Sub-GHz sweep", self.id)
        f0, step = float(f0), float(step)
        lo, hi = s.values.get("lo"), s.values.get("hi")
        s.values.update(f=f0, step=step, n=n, peak=_peak(vals), lo=f0 if lo is None else min(lo, f0),
                        hi=f0 + step * n if hi is None else max(hi, f0 + step * n), ms=int(ms))
        dev.touch(s)
        dev.emit(s, "sweep", {"f": f0, "step": step, "v": vals, "ms": int(ms)}, rate_limit=0)
        return True


# ----------------------------------------------------------------- key names
# lower-case key -> (sensor type, canonical field)
KEYS = {}


def _k(stype, canon, *names):
    for n in names:
        KEYS[n] = (stype, canon)


_k("imu", "ax", "ax", "accx", "acc_x", "accel_x", "acx", "x_acc")
_k("imu", "ay", "ay", "accy", "acc_y", "accel_y", "acy", "y_acc")
_k("imu", "az", "az", "accz", "acc_z", "accel_z", "acz", "z_acc")
_k("imu", "gx", "gx", "gyrox", "gyro_x", "gyx")
_k("imu", "gy", "gy", "gyroy", "gyro_y", "gyy")
_k("imu", "gz", "gz", "gyroz", "gyro_z", "gyz")
_k("imu", "mx", "mx", "magx", "mag_x")
_k("imu", "my", "my", "magy", "mag_y")
_k("imu", "mz", "mz", "magz", "mag_z")
_k("imu", "roll", "roll")
_k("imu", "pitch", "pitch")
_k("imu", "yaw", "yaw")
_k("imu", "heading", "heading", "hdg", "compass")
_k("env", "temp", "temp", "temperature", "tmp", "t_c", "tempc", "celsius")
_k("env", "hum", "hum", "humidity", "rh")
_k("env", "pres", "pres", "pressure", "press", "hpa", "baro")
_k("env", "lux", "lux", "light", "illuminance")
_k("env", "gas", "gas", "gas_res", "gasres")
_k("env", "iaq", "iaq")
_k("env", "uv", "uv", "uvi")
_k("air", "co2", "co2", "eco2")
_k("air", "voc", "voc", "tvoc")
_k("air", "pm1", "pm1", "pm1_0", "pm1.0")
_k("air", "pm25", "pm25", "pm2_5", "pm2.5")
_k("air", "pm10", "pm10")
_k("power", "vbat", "vbat", "bat", "batt", "battery", "battery_v", "volt", "voltage", "vin")
_k("power", "soc", "soc", "bat_pct", "battery_pct", "percent", "pct", "level")
_k("power", "ma", "ma", "current", "current_ma", "ibat")
_k("power", "charging", "charging", "chg")
_k("gps", "lat", "lat", "latitude")
_k("gps", "lon", "lon", "lng", "long", "longitude")
_k("gps", "sats_used", "sats", "satellites", "numsats")
_k("gps", "hdop", "hdop")
_k("gps", "speed_kmh", "speed", "kmh", "speed_kmh")
_k("gps", "course", "course", "cog")
_k("lora_rx", "rssi", "rssi")
_k("lora_rx", "snr", "snr")
_k("lora_rx", "freq_err", "freq_err", "ferr", "frequency_error")

# Fields that hold a number, so any text in them ("N/A") is a failed reading.
NUMERIC = ({canon for _, canon in KEYS.values()} | {"alt"}) - {"charging"}

# Each line of these types is a complete report. The firmware leaves out what it cannot
# work out, for example "swr" without a reference signal, so a missing field must not
# keep its old value.
REPORTS = {"swr", "trip", "nav", "fix_quality"}

# Short names that are only safe once the sensor type is known.
TYPED_ALIASES = {
    "env": {"t": "temp", "h": "hum", "p": "pres", "alt": "alt"},
    "power": {"v": "vbat", "i": "ma", "pct": "soc"},
    "gps": {"alt": "alt", "spd": "speed_kmh"},
    "imu": {"x": "ax", "y": "ay", "z": "az"},
}

TYPE_LABELS = {"imu": "IMU", "env": "Environment", "air": "Air quality", "power": "Power", "gps": "GNSS",
               "lora_rx": "LoRa receiver", "generic": "Data", "rf_sweep": "RF sweep", "mesh": "Meshtastic",
               "swr": "Antenna SWR", "trip": "GPS trip", "nav": "Home waypoint", "fix_quality": "GPS accuracy"}
KNOWN_TYPES = set(TYPE_LABELS)


def classify(values):
    """Split a flat dict of numbers into {sensor type: {canonical field: value}}."""
    out = {}
    has_latlon = any(KEYS.get(k.lower(), ("",))[0] == "gps" and KEYS[k.lower()][1] in ("lat", "lon") for k in values)
    for k, val in values.items():
        kl = k.lower()
        if kl in ("alt", "altitude"):
            out.setdefault("gps" if has_latlon else "env", {})["alt"] = val
            continue
        if kl == "fix" and has_latlon:
            out.setdefault("gps", {})["fix"] = val
            continue
        st, canon = KEYS.get(kl, ("generic", k))
        out.setdefault(st, {})[canon] = val
    return out


def _num(x):
    if isinstance(x, bool):
        return int(x)
    try:
        n = x if isinstance(x, (int, float)) else float(x)
        return n if math.isfinite(n) else None
    except (TypeError, ValueError, OverflowError):
        return None


def _failed(x):
    """True for a reading that is there but has no value: null, NaN or Infinity."""
    if x is None:
        return True
    try:
        return not math.isfinite(float(x))
    except OverflowError:
        return True
    except (TypeError, ValueError):
        return False


def _readings(body):
    """The numbers in a line, plus the failed readings of keys we know."""
    return {k: v for k, v in body.items()
            if _num(v) is not None or (_failed(v) and (k.lower() in KEYS or k.lower() in ("alt", "altitude")))}


def store_flat(dev, values, source):
    """Sort the readings of a line without a type into sensors. A sensor that has never
    given a value is not added for a failed reading: many boards print every field."""
    for st, vals in classify({k: v for k, v in values.items() if _num(v) is not None or _failed(v)}).items():
        if st in dev.sensors or any(_num(v) is not None for v in vals.values()):
            s = store(dev, st, vals, source=source)
            if st == "gps":
                locate(dev, s, vals)


def locate(dev, s, body):
    """Finish a GNSS reading. When the board sends a position but never a fix status,
    the status is worked out from the position."""
    placed = s.values.get("lat") is not None and s.values.get("lon") is not None
    if _num(body.get("fix")) is not None:
        s.fix_from_position = False
    elif ("lat" in body or "lon" in body) and ("fix" not in s.values or getattr(s, "fix_from_position", False)):
        s.fix_from_position = True
        s.values["fix"] = 3 if placed else 0
    if placed and ("lat" in body or "lon" in body):
        dev.emit(s, "fix", {"lat": s.values["lat"], "lon": s.values["lon"], "alt": s.values.get("alt"), "fix": s.values.get("fix")}, rate_limit=1.0)


def store(dev, stype, values, sid=None, label=None, source="kv"):
    """Merge numeric values into a sensor and emit a (rate-limited) sample.

    A failed reading replaces the old value with None: this line is newer, so the
    old value must not look live. An unknown field that never held a number is not a
    reading, so a null or a text such as "Inf" in it is left alone."""
    sid = sid or stype
    s = dev.sensor(sid, stype if stype in KNOWN_TYPES else "generic", label or TYPE_LABELS.get(stype, sid), source)
    clean = {}
    for k, val in values.items():
        n = _num(val)
        if n is not None:
            clean[k] = n
        elif k in NUMERIC or (_failed(val) and isinstance(s.values.get(k), (int, float))):
            s.values[k] = None
        elif isinstance(val, str) and len(val) < 80:
            s.values[k] = val
    s.values.update(clean)
    dev.touch(s)
    if clean:
        dev.emit(s, "sample", clean)
    return s


# ----------------------------------------------------------------- JSON lines
# C prints a failed float as nan, which is not JSON in any parser. Strings are matched
# first so that text inside them is left alone.
BARE_NAN_RE = re.compile(r'"(?:\\.|[^"\\])*"|-?\b(?:nan|inf|infinity|ovf)\b', re.I)


def _loads(line):
    try:
        return json.loads(line)
    except ValueError:
        if len(line) > 4096:
            raise
        return json.loads(BARE_NAN_RE.sub(lambda m: m.group(0) if m.group(0)[0] == '"' else "null", line))


class JsonLines:
    """The open format: see docs/device-protocol.md."""
    id, name = "spectra_json", "JSON lines"

    def accept(self, line, dev):
        if not (line.startswith("{") and line.endswith("}")):
            return False
        try:
            obj = _loads(line)
        except ValueError:
            return False
        if not isinstance(obj, dict):
            return False
        if "spectra" in obj or "hello" in obj:
            dev.set_hello(obj)
            return True
        # "t" and "s" are short forms of "type" and "sensor" only when they hold text;
        # {"t": 24.5} is a temperature.
        meta = {k for k in ("type", "t", "sensor", "s", "label") if isinstance(obj.get(k), str)}
        stype = next((obj[k] for k in ("type", "t") if k in meta), None)
        sid = next((obj[k] for k in ("sensor", "s") if k in meta), None)
        if stype or sid:
            body = {k: v for k, v in obj.items() if k not in meta}
            if not stype and sid:
                stype = sid if sid in KNOWN_TYPES else None
            self._one(dev, stype, sid, obj.get("label"), body)
            return True
        nested = {k: v for k, v in obj.items() if isinstance(v, dict)}
        if nested:
            for k, body in nested.items():
                self._one(dev, k if k in KNOWN_TYPES else None, k, None, body)
            return True
        store_flat(dev, obj, self.id)
        return True

    def _one(self, dev, stype, sid, label, body):
        if stype == "rf_sweep" and isinstance(body.get("v"), list):
            s = dev.sensor(sid or "sweep", "rf_sweep", label or "RF sweep", self.id)
            vals = [None if _num(x) is None else float(_num(x)) for x in body["v"]]
            f0, step = _num(body.get("f")), _num(body.get("step"))
            f0, step = float(f0 or 0), float(1 if step is None else step)
            s.values.update(f=f0, step=step, n=len(vals), peak=_peak(vals),
                            lo=min(s.values.get("lo", f0), f0), hi=max(s.values.get("hi", 0), f0 + step * len(vals)))
            dev.touch(s)
            data = {"f": f0, "step": step, "v": vals}
            if isinstance(body.get("unit"), str):
                data["unit"] = body["unit"][:12]
            dev.emit(s, "sweep", data, rate_limit=0)
            return
        if stype == "lora_rx" and ("data" in body or "len" in body):
            packet(dev, body.get("rssi"), body.get("snr"), body.get("data"), body.get("len"), self.id, sid)
            return
        if stype == "gps" and isinstance(body.get("sats"), list):
            s = dev.sensor(sid or "gps", "gps", label or "GNSS", self.id)
            s.values["sats"] = [x for x in body.pop("sats") if isinstance(x, dict)]
            s.values["sats_view"] = len(s.values["sats"])
        if stype is None:
            parts = classify(_readings(body))
            stype = max(parts, key=lambda k: len(parts[k])) if parts else "generic"
            body = {KEYS.get(k.lower(), (None, k))[1]: v for k, v in body.items()}
        else:
            alias = TYPED_ALIASES.get(stype, {})

            def canon(k):
                kl = k.lower()
                if kl in alias:
                    return alias[kl]
                if kl in KEYS and KEYS[kl][0] == stype:
                    return KEYS[kl][1]
                return k
            body = {canon(k): v for k, v in body.items()}
            if stype in REPORTS and (sid or stype) in dev.sensors:
                old = dev.sensors[sid or stype].values
                body = {**{k: None for k, v in old.items() if isinstance(v, (int, float))}, **body}
        s = store(dev, stype, body, sid=sid or stype, label=label, source=self.id)
        if stype == "gps":
            locate(dev, s, body)


# ----------------------------------------------------------------- LoRa packets
def packet(dev, rssi, snr, data, length, source, sid=None):
    s = dev.sensor(sid or "lora", "lora_rx", "LoRa receiver", source)
    v = s.values
    v["packets"] = v.get("packets", 0) + 1
    v["rssi"], v["snr"] = _num(rssi), _num(snr)
    dev.touch(s)
    text = data if isinstance(data, str) else (json.dumps(data) if data is not None else "")
    dev.emit(s, "packet", {"rssi": _num(rssi), "snr": _num(snr), "len": _num(length) if length is not None else len(text),
                           "data": text[:120]}, rate_limit=0)


RYLR_RE = re.compile(r"^\+RCV=(\d+),(\d+),(.*),(-?\d+),(-?\d+)\s*$")
RADIOLIB_RE = re.compile(r"^\[(SX\d+|LR\d+|LLCC68|RFM\d+|SX128\d)\]\s*(Data|RSSI|SNR|Frequency error)[^:]*:\s*(.*)$", re.I)
LORAH_RE = re.compile(r"received packet\s*['\"]?(.*?)['\"]?\s*with rssi\s*[:=]?\s*(-?\d+(?:\.\d+)?)(?:.*?snr\s*[:=]?\s*(-?\d+(?:\.\d+)?))?", re.I)
GENERIC_RX_RE = re.compile(r"\b(rx|recv|received|packet|pkt)\b", re.I)
RSSI_RE = re.compile(r"rssi\s*[:=]?\s*(-?\d+(?:\.\d+)?)", re.I)
SNR_RE = re.compile(r"snr\s*[:=]?\s*(-?\d+(?:\.\d+)?)", re.I)
TX_RE = re.compile(r"(sending packet|transmitting packet|\[(SX\d+|LR\d+|LLCC68)\]\s*transmitting|\btx done\b)", re.I)


class LoraLog:
    id, name = "lora_log", "LoRa packet logs (RadioLib, LoRa.h, RYLR AT)"

    def __init__(self):
        self.pending = None  # RadioLib prints data, RSSI and SNR on separate lines

    def accept(self, line, dev):
        m = RYLR_RE.match(line)
        if m:
            packet(dev, m.group(4), m.group(5), m.group(3), m.group(2), self.id)
            return True
        m = RADIOLIB_RE.match(line)
        if m:
            key, val = m.group(2).lower(), m.group(3).strip()
            now = time.time()
            if key == "data":
                self._flush(dev)
                self.pending = {"t": now, "data": val}
            elif self.pending and now - self.pending["t"] < 2:
                num = re.match(r"-?\d+(?:\.\d+)?", val)
                if num:
                    self.pending[key] = float(num.group(0))
                if "rssi" in self.pending and "snr" in self.pending:
                    self._flush(dev)
            return True
        m = LORAH_RE.search(line)
        if m:
            packet(dev, m.group(2), m.group(3), m.group(1), None, self.id)
            return True
        if TX_RE.search(line):
            s = dev.sensor("lora", "lora_rx", "LoRa receiver", self.id)
            s.values["tx"] = s.values.get("tx", 0) + 1
            dev.touch(s)
            dev.emit(s, "tx", {}, rate_limit=0)
            return True
        if GENERIC_RX_RE.search(line):
            r = RSSI_RE.search(line)
            if r:
                sn = SNR_RE.search(line)
                packet(dev, r.group(1), sn.group(1) if sn else None, line[:80], None, self.id)
                return True
        return False

    def _flush(self, dev):
        p, self.pending = self.pending, None
        if p and ("rssi" in p or "snr" in p):
            packet(dev, p.get("rssi"), p.get("snr"), p.get("data"), None, self.id)


# ----------------------------------------------------------------- Meshtastic
MESH_LOG_RE = re.compile(r"^(DEBUG|INFO|WARN|ERROR|CRIT|TRACE)\s*\|")


class MeshtasticLog:
    id, name = "meshtastic", "Meshtastic firmware"

    def accept(self, line, dev):
        if not MESH_LOG_RE.match(line):
            return False
        s = dev.sensor("mesh", "mesh", "Meshtastic", self.id)
        s.values["log_lines"] = s.values.get("log_lines", 0) + 1
        m = re.search(r"from=0x([0-9a-f]+)", line)
        if m:
            nodes = s.values.setdefault("nodes", [])
            if m.group(1) not in nodes:
                nodes.append(m.group(1))
                del nodes[:-64]
        r, sn = RSSI_RE.search(line), SNR_RE.search(line)
        if r:
            s.values["rssi"] = float(r.group(1))
        if sn:
            s.values["snr"] = float(sn.group(1))
        dev.touch(s)
        return True


def meshtastic_binary(dev):
    s = dev.sensor("mesh", "mesh", "Meshtastic", "meshtastic")
    s.values["frames"] = s.values.get("frames", 0) + 1
    dev.touch(s)


# ----------------------------------------------------------------- key=value
KV_RE = re.compile(r"(?<![A-Za-z_])([A-Za-z_][\w.]{0,40})\s*[:=]\s*(-?(?:\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|(?:nan|NaN|inf|ovf)(?=[CFV]?\b)))")


def _reading(text):
    """The number in a text, or None for nan, inf and Arduino's ovf."""
    try:
        return _num(float(text))
    except ValueError:
        return None


class KeyValue:
    """temp=24.1 hum=40   or   ax:0.01, ay:-0.98   (also Arduino Serial Plotter labels)"""
    id, name = "kv", "key=value text"

    def accept(self, line, dev):
        pairs = KV_RE.findall(line)
        if not pairs:
            return False
        vals = {k: _reading(v) for k, v in pairs}
        known = sum(1 for k in vals if k.lower() in KEYS or k.lower() in ("alt", "altitude"))
        if len(vals) < 2 and not known:
            return False
        # Mostly prose with a number or two in it is a log line, not data.
        if len(re.sub(KV_RE, "", line).split()) > 2 * len(vals) + 2:
            return False
        store_flat(dev, vals, self.id)
        return True


# ----------------------------------------------------------------- plain numbers
_N = r"-?(?:\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|nan|NaN|inf|ovf)"
NUMS_RE = re.compile(r"^\s*%s(?:[\s,;\t]+%s)*\s*$" % (_N, _N))


class Plotter:
    """Unlabelled numbers, one sample per line (Arduino Serial Plotter style)."""
    id, name = "plotter", "Plain numbers (Serial Plotter)"

    def accept(self, line, dev):
        if not NUMS_RE.match(line):
            return False
        nums = [_reading(x) for x in re.split(r"[\s,;\t]+", line.strip()) if x]
        if len(nums) > 16 or all(n is None for n in nums):
            return False
        store(dev, "generic", {"ch%d" % (i + 1): n for i, n in enumerate(nums)}, sid="plot", label="Plotter", source=self.id)
        return True


def make_parsers():
    return [Nmea(), RssiSweep(), JsonLines(), MeshtasticLog(), LoraLog(), KeyValue(), Plotter()]


PROTOCOL_NAMES = {p.id: p.name for p in make_parsers()}
PROTOCOL_NAMES["meshtastic"] = MeshtasticLog.name
