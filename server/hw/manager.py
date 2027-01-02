"""Finds serial devices, listens to them and turns what they print into sensors.

1. Every 2 s the serial ports are listed. A new USB port is matched against the
   presets (USB bridge and candidate boards) and opened read-only in spirit:
   we never write to it, and DTR/RTS stay low so ESP32 boards are not reset.
2. Each line is offered to the protocol parsers. Whatever they recognise
   becomes a sensor (GNSS, LoRa, IMU...), which the dashboard shows with the
   matching panel preset.
3. A port can be released from the dashboard so another program (Arduino IDE,
   esptool, Meshtastic) can use it. Released ports stay released when the board
   re-enumerates, until they are attached again or the server restarts.
"""
import collections
import json
import os
import threading
import time
import types

try:
    import serial
    from serial.tools import list_ports
    HAVE_SERIAL = True
    IMPORT_ERROR = None
except Exception as e:  # pragma: no cover
    serial = None
    list_ports = None
    HAVE_SERIAL = False
    IMPORT_ERROR = str(e)

from . import presets
from .espsdr import EspSdr, ProtocolError, sweep_line
from .protocols import PROTOCOL_NAMES, Sensor, make_parsers, meshtastic_binary
from .recording import Recorder, entries, read_header

NATIVE_USB_VIDS = {0x303A, 0x239A, 0x2E8A, 0x2886, 0x16C0, 0x0483, 0x1915, 0x2341, 0x0D28}
MESH_MAGIC = b"\x94\xc3"


class Device:
    virtual = False  # True for devices that are not a serial port

    def __init__(self, mgr, p):
        self.mgr = mgr
        self.id = p.device
        self.port = p.device
        self.vid, self.pid = p.vid, p.pid
        self.serial_number = p.serial_number
        self.key = "%s:%s:%s" % (p.vid, p.pid, p.serial_number) if p.serial_number else p.device
        self.description = p.description or p.device
        self.manufacturer = p.manufacturer
        self.product = p.product
        self.usb = presets.usb_info(p.vid, p.pid)
        self.candidates = presets.candidates(p.vid, p.pid)
        default_bauds = (self.usb or {}).get("bauds") or [115200, 9600, 57600, 38400, 4800]
        self.bauds = list(dict.fromkeys(default_bauds + [115200, 9600, 57600, 38400, 4800]))
        self.native = p.vid in NATIVE_USB_VIDS
        self.baud = self.bauds[0]
        self.fixed_baud = False
        self.sensors = {}
        self.parsers = make_parsers()
        self.protocols = collections.Counter()
        self.hello = None
        self.stats = {}
        self.state, self.error = "opening", None
        self.bytes = 0
        self.line_times = collections.deque(maxlen=4000)
        self.first = time.time()
        self.last = None
        self.thread = None
        self.stop_evt = threading.Event()
        self.ser = None
        self.buf = b""
        self.recorder = Recorder(mgr.record, self, mgr.log) if mgr.record and not self.virtual else None

    # ------------------------------------------------ used by the parsers
    def sensor(self, sid, stype, label, source):
        s = self.sensors.get(sid)
        if s is None:
            s = Sensor(sid, stype, label, source)
            self.sensors[sid] = s
            self.mgr.log("hw", "%s  found %s (%s)" % (self.port, label, PROTOCOL_NAMES.get(source, source)))
        return s

    def touch(self, s):
        s.t = time.time()
        s.count += 1

    def emit(self, s, kind, data, rate_limit=0.04):
        now = time.time()
        if rate_limit and now - s._last_emit < rate_limit:
            return
        s._last_emit = now
        self.mgr.push(self.id, s.id, kind, data)

    def set_hello(self, obj):
        first = self.hello is None
        self.hello = {k: obj[k] for k in list(obj)[:24] if isinstance(obj[k], (str, int, float, bool, list))}
        if obj.get("board") in presets.BOARD_BY_ID and obj["board"] not in self.candidates[:1]:
            self.candidates = [obj["board"]] + [c for c in self.candidates if c != obj["board"]]
        if first:
            self.mgr.log("hw", "%s  says hello: %s" % (self.port, obj.get("name") or obj.get("board") or "device"))

    # ------------------------------------------------ reader thread
    def start(self):
        self.stop_evt.clear()
        self.state, self.error = "opening", None
        self.thread = threading.Thread(target=self.run, daemon=True, name="serial-" + self.port)
        self.thread.start()

    def stop(self):
        self.stop_evt.set()
        ser = self.ser
        if ser is not None:
            try:
                ser.cancel_read()
            except Exception:
                pass
        if self.thread and self.thread is not threading.current_thread():
            self.thread.join(timeout=2)
        self.thread = None
        if self.recorder:
            self.recorder.close()

    def _open(self):
        s = serial.Serial()
        s.port = self.port
        s.baudrate = self.baud
        s.timeout = 0.25
        s.dtr = False   # keep ESP32 / Arduino auto-reset circuits idle
        s.rts = False
        s.open()
        return s

    def run(self):
        while not self.stop_evt.is_set():
            try:
                self.ser = self._open()
            except (serial.SerialException, OSError) as e:
                msg = str(e)
                busy = "denied" in msg.lower() or "busy" in msg.lower() or "in use" in msg.lower()
                with self.mgr.lock:
                    self.state = "busy" if busy else "error"
                    self.error = "In use by another program" if busy else msg[:160]
                self.stop_evt.wait(5)
                continue
            with self.mgr.lock:
                self.state, self.error = "listening", None
            self._read_loop()
            try:
                self.ser.close()
            except Exception:
                pass
            self.ser = None
            if self.state == "baud":
                continue
            if not self.stop_evt.is_set():
                self.stop_evt.wait(2)

    def _read_loop(self):
        self.buf = b""
        opened = time.time()
        if self.recorder:
            self.recorder.opened(self.baud)
        probe_bytes, probe_printable, probe_newlines = 0, 0, 0
        while not self.stop_evt.is_set():
            try:
                chunk = self.ser.read(4096)
            except (serial.SerialException, OSError) as e:
                with self.mgr.lock:
                    self.state, self.error = "error", "Read failed: %s" % str(e)[:120]
                return
            now = time.time()
            if not chunk:
                self._idle(now, opened)
                continue
            # auto-baud on UART bridges: garbage means the wrong speed
            if not self.native and not self.fixed_baud and now - opened < 6:
                probe_bytes += len(chunk)
                probe_printable += sum(1 for b in chunk if 32 <= b < 127 or b in (9, 10, 13))
                probe_newlines += chunk.count(b"\n")
                if probe_bytes >= 200 and (probe_printable / probe_bytes < 0.85 or probe_newlines == 0) and MESH_MAGIC not in chunk:
                    i = self.bauds.index(self.baud) if self.baud in self.bauds else -1
                    self.baud = self.bauds[(i + 1) % len(self.bauds)]
                    with self.mgr.lock:
                        self.bytes += len(chunk)
                        self.state = "baud"
                    self.mgr.log("hw", "%s  unreadable, trying %d baud" % (self.port, self.baud))
                    return
            if self.recorder:
                self.recorder.data(chunk)
            self._feed(chunk, now)

    def _idle(self, now, opened):
        with self.mgr.lock:
            if self.state == "live" and self.last and now - self.last > 10:
                self.state = "silent"
            elif self.state == "listening" and now - opened > 5:
                self.state = "silent"

    def _feed(self, chunk, now):
        """Take bytes as they arrive, from a port or a recording, and parse the whole lines."""
        with self.mgr.lock:
            self.bytes += len(chunk)
            if MESH_MAGIC in chunk:
                meshtastic_binary(self)
                self.protocols["meshtastic"] += 1
            self.buf += chunk
            if len(self.buf) > 16384 and b"\n" not in self.buf:
                self.buf = b""
                return
            *lines, self.buf = self.buf.split(b"\n")
            for raw in lines:
                self._line(raw.rstrip(b"\r"), now)

    def _line(self, raw, now):
        if not raw:
            return
        text = raw.decode("utf-8", errors="replace").strip()
        if not text:
            return
        self.last = now
        self.line_times.append(now)
        if self.state != "live":
            self.state = "live"
        proto = None
        for p in self.parsers:
            try:
                if p.accept(text, self):
                    proto = p.id
                    break
            except Exception as e:  # a bad line must never kill the reader
                self.stats["parse_errors"] = self.stats.get("parse_errors", 0) + 1
                self.stats["last_parse_error"] = "%s: %s" % (p.id, e)
        if proto:
            self.protocols[proto] += 1
        self.mgr.push(self.id, None, "line", {"text": text[:240], "p": proto})

    # ------------------------------------------------ view
    def rate(self, now):
        return round(sum(1 for t in self.line_times if now - t <= 5) / 5.0, 1)

    def public(self, now):
        return {
            "id": self.id, "port": self.port, "key": self.key,
            "vid": ("%04X" % self.vid) if self.vid is not None else None,
            "pid": ("%04X" % self.pid) if self.pid is not None else None,
            "serial": self.serial_number, "description": self.description,
            "manufacturer": self.manufacturer, "product": self.product,
            "usb": self.usb, "candidates": self.candidates, "hello": self.hello,
            "state": self.state, "error": self.error, "baud": None if self.native else self.baud,
            "native_usb": self.native, "replay": isinstance(self, ReplayDevice), "bytes": self.bytes, "rate": self.rate(now),
            "protocols": [{"id": k, "name": PROTOCOL_NAMES.get(k, k), "lines": n} for k, n in self.protocols.most_common()],
            "sensors": [s.public() for s in self.sensors.values()],
            "stats": dict(self.stats), "first": self.first, "last": self.last,
        }


class HwManager:
    def __init__(self, log, enabled=True, skip=(), only=(), demo=False, demo_gps=False,
                 record=None, replay=(), esp_sdr=()):
        self.demo = demo
        self.demo_gps = demo_gps
        self.record = record  # folder for recordings, or None
        self.replay = replay  # recordings to play back
        self.esp_sdr = {s.upper() for s in esp_sdr}  # ports with an ESP-SDR board
        self.lock = threading.RLock()
        self._log = log
        self.enabled = enabled and HAVE_SERIAL
        self.skip = {s.upper() for s in skip}
        self.only = {s.upper() for s in only}
        self.devices = {}
        self.released = set()
        self.ignored = {}
        self.events = collections.deque(maxlen=8000)
        self.seq = 0
        self.last_scan = None

    def log(self, tag, msg):
        self._log(tag, msg)

    def push(self, dev_id, sid, kind, data):
        self.seq += 1
        self.events.append({"seq": self.seq, "t": time.time(), "dev": dev_id, "sid": sid, "kind": kind, "data": data})

    # ------------------------------------------------ discovery
    def start(self):
        if self.demo:
            d = DemoDevice(self)
            self.devices[d.id] = d
            self.log("hw", "DEMO  virtual device started (--demo-device)")
            d.start()
        if self.demo_gps:
            d = DemoGpsLab(self)
            self.devices[d.id] = d
            self.log("hw", "DEMO  virtual gps-lab board started (--demo-gps)")
            d.start()
        for path in self.replay:
            d = ReplayDevice(self, path)
            self.devices[d.id] = d
            self.log("hw", "%s  playing back %s" % (d.port, path))
            d.start()
        if not self.enabled:
            return
        threading.Thread(target=self._loop, daemon=True, name="hw-scan").start()

    def _loop(self):
        while True:
            try:
                self.scan()
            except Exception as e:  # keep scanning
                self.log("hw", "port scan failed: %s" % e)
            time.sleep(2)

    def scan(self):
        ports = list_ports.comports()
        present = set()
        new = []
        with self.lock:
            self.last_scan = time.time()
            for p in ports:
                name = p.device.upper()
                if self.only and name not in self.only:
                    continue
                if name in self.skip:
                    self.ignored[p.device] = "Skipped by --serial-skip"
                    continue
                hwid = (p.hwid or "").upper()
                if p.vid is None and ("BTHENUM" in hwid or "bluetooth" in (p.description or "").lower()):
                    # Opening a Bluetooth serial link makes Windows try to connect to the paired device.
                    self.ignored[p.device] = "Bluetooth serial link"
                    continue
                if p.vid is None and not self.only:
                    self.ignored[p.device] = "Not a USB device"
                    continue
                present.add(p.device)
                if p.device not in self.devices:
                    d = (EspSdrDevice if name in self.esp_sdr else Device)(self, p)
                    self.devices[p.device] = d
                    new.append(d)
            gone = [d for k, d in self.devices.items() if k not in present and not d.virtual]
            for d in gone:
                del self.devices[d.id]
        for d in gone:
            d.stop()
            self.log("hw", "%s  disconnected" % d.port)
            with self.lock:
                self.push(d.id, None, "gone", {})
        for d in new:
            name = (d.usb or {}).get("bridge") or d.description
            self.log("hw", "%s  connected: %s" % (d.port, name))
            if d.key in self.released:
                d.state = "released"
            else:
                d.start()

    # ------------------------------------------------ API
    def snapshot(self, since):
        now = time.time()
        with self.lock:
            reset = since > self.seq or (self.events and since < self.events[0]["seq"] - 1 and since != 0)
            if reset:
                since = 0
            evs = [e for e in self.events if e["seq"] > since]
            # keep the response small: newest console lines only, all data events
            lines = [e for e in evs if e["kind"] == "line"]
            if len(lines) > 120:
                drop = {id(e) for e in lines[:-120]}
                evs = [e for e in evs if id(e) not in drop]
            if len(evs) > 2500:
                evs = evs[-2500:]
            return {
                "enabled": self.enabled, "error": None if HAVE_SERIAL else "pyserial is not installed: %s" % IMPORT_ERROR,
                "seq": self.seq, "reset": bool(reset), "now": now,
                "devices": [d.public(now) for d in self.devices.values()],
                "ignored": [{"port": k, "why": v} for k, v in self.ignored.items()],
                "events": evs,
            }

    def command(self, body):
        dev_id = body.get("id")
        action = body.get("action")
        with self.lock:
            d = self.devices.get(dev_id)
        if d is None:
            raise ValueError("unknown device")
        if action == "release":
            self.released.add(d.key)
            d.stop()
            with self.lock:
                d.state, d.error = "released", None
            self.log("hw", "%s  released" % d.port)
        elif action == "attach":
            self.released.discard(d.key)
            if d.thread is None or not d.thread.is_alive():  # a recording that ended plays again
                d.start()
            self.log("hw", "%s  attached" % d.port)
        elif action == "baud":
            baud = int(body.get("baud") or 0)
            if baud not in (1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600):
                raise ValueError("unsupported baud rate")
            d.stop()
            d.baud, d.fixed_baud = baud, True
            if d.key not in self.released:
                d.start()
            self.log("hw", "%s  baud set to %d" % (d.port, baud))
        else:
            raise ValueError("unknown action")
        with self.lock:
            return d.public(time.time())


# ---------------------------------------------------------------- ESP-SDR
class EspSdrDevice(Device):
    """A board running ESP-SDR. It only answers questions, so this is the one kind of
    device Spectra writes to, and only on ports named with --esp-sdr."""

    def __init__(self, mgr, p):
        super().__init__(mgr, p)
        self.native = True  # the firmware has one fixed speed
        self.baud = 2000000

    def _send(self, text):
        chunk = text.encode() + b"\n"
        if self.recorder:
            self.recorder.data(chunk)
        self._feed(chunk, time.time())

    def _read_loop(self):
        self.buf = b""
        if self.recorder:
            self.recorder.opened(self.baud)
        radio = EspSdr(self.ser, self.stop_evt.is_set)
        try:
            radio.connect()
            self._send(json.dumps({"spectra": 1, "name": "ESP-SDR (%s)" % radio.name, "fw": "esp-sdr", "off": ["gps", "lora_rx", "power", "swr"]}))
            while not self.stop_evt.is_set():
                self._send(sweep_line(radio.sweep()))
        except (ProtocolError, serial.SerialException, OSError) as e:
            if not self.stop_evt.is_set():
                with self.mgr.lock:
                    self.state, self.error = "error", "ESP-SDR: %s" % str(e)[:140]
        finally:
            radio.release()


# ---------------------------------------------------------------- recordings
class ReplayDevice(Device):
    """Plays a recording back at the speed it was made, through the same parsers."""
    virtual = True

    def __init__(self, mgr, path):
        head = read_header(path)
        name = "REPLAY " + os.path.splitext(os.path.basename(path))[0]
        n = 1
        while name + ("" if n == 1 else " (%d)" % n) in mgr.devices:
            n += 1
        p = types.SimpleNamespace(device=name + ("" if n == 1 else " (%d)" % n), vid=head["vid"], pid=head["pid"], serial_number=None,
                                  description=head["description"] or "Recording", manufacturer=head["manufacturer"], product=head["product"])
        super().__init__(mgr, p)
        self.native = True  # no baud rate to choose
        self.path = path

    def run(self):
        opened, start = time.time(), time.monotonic()
        with self.mgr.lock:  # start afresh when it is played again
            self.sensors, self.parsers = {}, make_parsers()
            self.protocols.clear()
            self.line_times.clear()
            self.hello, self.stats, self.buf, self.bytes, self.last = None, {}, b"", 0, None
            self.state = "listening"
        try:
            for t, kind, value in entries(self.path):
                while (wait := t - (time.monotonic() - start)) > 0:
                    if self.stop_evt.wait(min(wait, 0.25)):
                        return
                    self._idle(time.time(), opened)
                if self.stop_evt.is_set():
                    return
                if kind == "data":
                    self._feed(value, time.time())
                else:  # the port was opened again: a half line from before is lost
                    self.buf = b""
        except OSError as e:
            with self.mgr.lock:
                self.state, self.error = "error", "Cannot read the recording: %s" % str(e)[:120]
            return
        with self.mgr.lock:
            self.state = "ended"
        self.mgr.log("hw", "%s  recording ended" % self.port)


# ---------------------------------------------------------------- demo device
class DemoDevice(Device):
    """A virtual board that prints made-up GNSS, IMU, LoRa, environment, air and
    battery lines through the same parsers. Only created with --demo-device."""
    virtual = True

    def __init__(self, mgr):
        p = types.SimpleNamespace(device="DEMO", vid=None, pid=None, serial_number="demo",
                                  description="Demo device (--demo-device)", manufacturer=None, product=None)
        super().__init__(mgr, p)
        self.native = True
        self.candidates = ["lilygo_tbeam_supreme", "serial_generic"]

    def run(self):
        import math
        import random

        def nmea(body):
            c = 0
            for ch in body:
                c ^= ord(ch)
            return "$%s*%02X" % (body, c)

        def dm(v, deg_digits):
            a = abs(v)
            d = int(a)
            return "%0*d%07.4f" % (deg_digits, d, (a - d) * 60)

        sats = [("GP", "%02d" % random.randint(1, 32), random.randint(5, 85), random.randint(0, 359)) for _ in range(9)]
        sats += [("GL", str(random.randint(65, 88)), random.randint(5, 85), random.randint(0, 359)) for _ in range(5)]
        sats += [("GA", "%02d" % random.randint(1, 36), random.randint(5, 85), random.randint(0, 359)) for _ in range(4)]
        lat0, lon0 = -6.2000, 106.8166
        t0 = time.time()
        k = 0
        with self.mgr.lock:
            self.state = "live"
            self._line(b'{"spectra":1,"name":"Demo tracker","board":"lilygo_tbeam_supreme","fw":"demo"}', time.time())
        while not self.stop_evt.wait(0.05):
            now = time.time()
            t = now - t0
            k += 1
            out = []
            roll, pitch = 20 * math.sin(t / 3), 12 * math.sin(t / 5)
            r, pch = math.radians(roll), math.radians(pitch)
            out.append(json.dumps({"type": "imu", "ax": round(-math.sin(pch) + random.gauss(0, .01), 3),
                                   "ay": round(math.sin(r) * math.cos(pch) + random.gauss(0, .01), 3),
                                   "az": round(math.cos(r) * math.cos(pch) + random.gauss(0, .01), 3),
                                   "gx": round(20 / 3 * math.cos(t / 3) + random.gauss(0, .3), 2),
                                   "gy": round(12 / 5 * math.cos(t / 5) + random.gauss(0, .3), 2),
                                   "gz": round(random.gauss(0, .3), 2), "heading": round((t * 6) % 360, 1)}))
            if k % 20 == 0:
                lat = lat0 + 0.0008 * math.sin(t / 40)
                lon = lon0 + 0.0008 * math.cos(t / 40)
                hh = time.strftime("%H%M%S", time.gmtime(now))
                out.append(nmea("GNGGA,%s.00,%s,%s,%s,%s,1,%02d,0.9,%.1f,M,4.0,M,," % (
                    hh, dm(lat, 2), "S" if lat < 0 else "N", dm(lon, 3), "W" if lon < 0 else "E", 11, 12 + 2 * math.sin(t / 9))))
                out.append(nmea("GNRMC,%s.00,A,%s,%s,%s,%s,%.1f,%.1f,%s,,,A" % (
                    hh, dm(lat, 2), "S" if lat < 0 else "N", dm(lon, 3), "W" if lon < 0 else "E", 2.1, (t * 9) % 360, time.strftime("%d%m%y", time.gmtime(now)))))
                for talker in ("GP", "GL", "GA"):
                    lst = [s for s in sats if s[0] == talker]
                    used = [s[1] for s in lst if s[2] > 15][:12]
                    out.append(nmea("GNGSA,A,3,%s,1.6,0.9,1.3,%d" % (",".join((used + [""] * 12)[:12]), {"GP": 1, "GL": 2, "GA": 3}[talker])))
                    n = (len(lst) + 3) // 4
                    for i in range(n):
                        grp = lst[i * 4:i * 4 + 4]
                        body = ",".join("%s,%02d,%03d,%s" % (s[1], s[2], s[3], "%02d" % max(0, int(s[2] / 2 + 10 + random.gauss(0, 2))) if s[2] > 10 else "") for s in grp)
                        out.append(nmea("%sGSV,%d,%d,%02d,%s" % (talker, n, i + 1, len(lst), body)))
            if k % 40 == 0:
                out.append("temp=%.2f hum=%.1f pres=%.1f" % (27 + math.sin(t / 60), 64 + 3 * math.sin(t / 45), 1008.4 + .3 * math.sin(t / 80)))
            if k % 60 == 0:
                out.append(json.dumps({"type": "air", "co2": int(620 + 300 * (1 + math.sin(t / 50))), "pm25": round(12 + 8 * math.sin(t / 30), 1), "voc": int(140 + 60 * math.sin(t / 25))}))
            if k % 100 == 0:
                out.append(json.dumps({"type": "power", "v": round(3.95 - t / 36000, 3), "ma": round(-85 + random.gauss(0, 4), 1), "charging": 0}))
            if k % 70 == 0 and random.random() < .7:
                out += ["[SX1262] Data:\t\tnode-%02d hello #%d" % (random.randint(1, 4), k), "[SX1262] RSSI:\t\t%.2f dBm" % random.uniform(-118, -60), "[SX1262] SNR:\t\t%.2f dB" % random.uniform(-12, 11)]
            self.bytes += sum(len(x) + 2 for x in out)
            with self.mgr.lock:
                for line in out:
                    self._line(line.encode(), now)

    def stop(self):
        self.stop_evt.set()
        if self.thread and self.thread is not threading.current_thread():
            self.thread.join(timeout=2)
        self.thread = None


class DemoGpsLab(Device):
    """A virtual Heltec V4 running gps-lab: someone walking a loop, with the trip, home
    and accuracy lines the real firmware prints. Only created with --demo-gps."""
    virtual = True

    def __init__(self, mgr):
        p = types.SimpleNamespace(device="DEMO-GPS", vid=None, pid=None, serial_number="demo-gps",
                                  description="Demo gps-lab board (--demo-gps)", manufacturer=None, product=None)
        super().__init__(mgr, p)
        self.native = True
        self.candidates = ["heltec_v4", "serial_generic"]

    def run(self):
        import math
        import random

        def nmea(body):
            c = 0
            for ch in body:
                c ^= ord(ch)
            return "$%s*%02X" % (body, c)

        def dm(v, deg_digits):
            a = abs(v)
            d = int(a)
            return "%0*d%07.4f" % (deg_digits, d, (a - d) * 60)

        def dist(a, b):
            k = math.cos(math.radians(a[0])) * 111320
            return math.hypot((b[1] - a[1]) * k, (b[0] - a[0]) * 110540)

        hello = json.dumps({"spectra": 1, "name": "Heltec V4 gps-lab (demo)", "board": "heltec_v4", "fw": "gps-lab 1.0",
                            "tx": False, "lora": "asleep", "off": ["rf_sweep", "lora_rx"], "page": "GPS"})
        sats = [("GP", random.randint(1, 32), random.randint(5, 85), random.randint(0, 359)) for _ in range(8)]
        sats += [("BD", random.randint(1, 60), random.randint(5, 85), random.randint(0, 359)) for _ in range(6)]
        home = (-6.17540, 106.82720)
        t0 = time.time()
        last_hello = last_json = 0
        prev = home
        trip = {"dist": 0.0, "max": 0.0, "moving": 0.0, "gain": 0.0, "loss": 0.0}
        alt_anchor = 8.0
        still = []
        with self.mgr.lock:
            self.state = "live"
        while not self.stop_evt.wait(1.0):
            now = time.time()
            t = now - t0
            out = []
            if now - last_hello > 30:
                last_hello = now
                out.append(hello)
            # stand still at home for 1.5 minutes, then walk a ~350 m loop at walking pace (4.5 minutes)
            phase = (t + 270) % 360
            walking = phase < 270
            a = (phase / 270) * 2 * math.pi if walking else 0
            k = math.cos(math.radians(home[0]))
            lat = home[0] + 0.0004 * (1 - math.cos(a)) + random.gauss(0, 0.000012)
            lon = home[1] + 0.0006 * math.sin(a) + random.gauss(0, 0.000012)
            alt = 8 + 14 * (1 - math.cos(a)) / 2 + random.gauss(0, 0.8)
            vn = 0.0004 * 110540 * math.sin(a) * 2 * math.pi / 270     # m/s north
            ve = 0.0006 * 111320 * k * math.cos(a) * 2 * math.pi / 270  # m/s east
            kmh = math.hypot(vn, ve) * 3.6 + random.gauss(0, 0.2) if walking else random.uniform(0, 0.4)
            course = (math.degrees(math.atan2(ve, vn)) + 360) % 360
            hh = time.strftime("%H%M%S", time.gmtime(now))
            ns, ew = "S" if lat < 0 else "N", "W" if lon < 0 else "E"
            out.append(nmea("GNGGA,%s.000,%s,%s,%s,%s,1,%02d,%.1f,%.1f,M,0.0,M,," % (hh, dm(lat, 2), ns, dm(lon, 3), ew, 11, 1.1, alt)))
            out.append(nmea("GNRMC,%s.000,A,%s,%s,%s,%s,%.2f,%.1f,%s,,,A,V" % (
                hh, dm(lat, 2), ns, dm(lon, 3), ew, kmh / 1.852, course, time.strftime("%d%m%y", time.gmtime(now)))))
            for talker, sid in (("GP", 1), ("BD", 4)):
                lst = [x for x in sats if x[0] == talker]
                used = ["%02d" % x[1] for x in lst if x[2] > 15][:12]
                out.append(nmea("GNGSA,A,3,%s,1.9,1.1,1.6,%d" % (",".join((used + [""] * 12)[:12]), sid)))
                n = (len(lst) + 3) // 4
                for i in range(n):
                    grp = lst[i * 4:i * 4 + 4]
                    body = ",".join("%02d,%02d,%03d,%02d" % (x[1], x[2], x[3], max(0, int(x[2] / 2 + 12 + random.gauss(0, 2)))) for x in grp)
                    out.append(nmea("%sGSV,%d,%d,%02d,%s,0" % (talker, n, i + 1, len(lst), body)))
            out.append(nmea("GPTXT,01,01,01,ANTENNA OK"))
            # trip, home and accuracy, as gps-lab computes them
            d = dist(prev, (lat, lon))
            if kmh >= 1.5 and d >= 5:
                trip["dist"] += d
                prev = (lat, lon)
            if kmh >= 1.5:
                trip["moving"] += 1
            trip["max"] = max(trip["max"], kmh)
            if alt - alt_anchor >= 3:
                trip["gain"] += alt - alt_anchor
                alt_anchor = alt
            elif alt - alt_anchor <= -3:
                trip["loss"] += alt_anchor - alt
                alt_anchor = alt
            if walking:
                still = []
            else:
                still = (still + [(lat, lon, alt)])[-120:]
            if now - last_json >= 5:
                last_json = now
                avg = trip["dist"] / 1000 / (trip["moving"] / 3600) if trip["moving"] > 10 else 0
                out.append(json.dumps({"type": "trip", "dist_km": round(trip["dist"] / 1000, 3), "speed_kmh": round(kmh, 1),
                                       "max_kmh": round(trip["max"], 1), "avg_kmh": round(avg, 1),
                                       "moving_min": round(trip["moving"] / 60, 1), "gain_m": round(trip["gain"]),
                                       "loss_m": round(trip["loss"])}))
                dh = dist((lat, lon), home)
                k = math.cos(math.radians(lat))
                brg = (math.degrees(math.atan2((home[1] - lon) * k, home[0] - lat)) + 360) % 360
                nav = {"type": "nav", "dist_m": round(dh, 1), "bearing": round(brg), "dalt_m": round(8 - alt)}
                if walking:
                    nav["eta_min"] = round(dh / 1000 / kmh * 60, 1)
                out.append(json.dumps(nav))
                if len(still) >= 5:
                    mla = sum(p[0] for p in still) / len(still)
                    mlo = sum(p[1] for p in still) / len(still)
                    mal = sum(p[2] for p in still) / len(still)
                    r = sorted(dist((mla, mlo), (p[0], p[1])) for p in still)
                    out.append(json.dumps({"type": "fix_quality", "cep50_m": round(r[len(r) // 2], 2),
                                           "cep95_m": round(r[min(len(r) - 1, math.ceil(len(r) * .95) - 1)], 2),
                                           "drms2_m": round(2 * math.sqrt(sum(x * x for x in r) / len(r)), 2),
                                           "vsd_m": round(math.sqrt(sum((p[2] - mal) ** 2 for p in still) / max(1, len(still) - 1)), 2),
                                           "n": len(still), "hdop": 1.1, "ttff_s": 31}))
                out.append(json.dumps({"type": "power", "v": round(4.05 - t / 40000, 3), "pct": 86, "trend_mv_min": -1.4, "state": "ON BATT"}))
            self.bytes += sum(len(x) + 2 for x in out)
            with self.mgr.lock:
                for line in out:
                    self._line(line.encode(), now)

    def stop(self):
        self.stop_evt.set()
        if self.thread and self.thread is not threading.current_thread():
            self.thread.join(timeout=2)
