"""Recordings: what a board sent, saved to a file that can be played back later.

A recording is a text file with one JSON object per line. The first line says what
was recorded, the others follow in the order they happened. "t" is seconds since the
recording began:

  {"spectra_recording": 1, "recorded": "2027-01-02T06:00:00Z", "port": "COM5", ...}
  {"t": 0.0, "baud": 115200}          the port was opened at this speed
  {"t": 0.25, "d": "temp=24.1\\r\\n"}   text, exactly as it arrived
  {"t": 0.5, "x": "94c30004"}         bytes that are not valid UTF-8, as hex

The bytes are kept as they arrived, before any parser sees them, so a recording also
shows what the parsers got wrong. The board's USB serial number is left out.
"""
import json
import math
import os
import re
import time

VERSION = 1
MAX_BYTES = 100 * 1000 * 1000  # stop here, so that a forgotten recording cannot fill the disk
MAX_LINE = 65536  # no line we write is longer: a port delivers at most 4096 bytes at a time


class Recorder:
    """Writes one device's recording. The file is created when the first data arrives."""

    def __init__(self, folder, device, log, max_bytes=MAX_BYTES):
        self.folder, self.device, self.log, self.max_bytes = folder, device, log, max_bytes
        self.path = None
        self.size = 0
        self.stopped = False
        self._file = None
        self._start = None
        self._baud = None

    def opened(self, baud):
        """The port was opened. Written down together with the next data."""
        self._baud = baud

    def data(self, chunk):
        if self.stopped:
            return
        try:
            if self._file is None:
                self._open()
            t = round(time.monotonic() - self._start, 3)
            if self._baud is not None:
                self._write({"t": t, "baud": self._baud})
                self._baud = None
            try:
                self._write({"t": t, "d": chunk.decode("utf-8")})
            except UnicodeDecodeError:
                self._write({"t": t, "x": chunk.hex()})
            self._file.flush()
        except OSError as e:  # a full disk must not stop the dashboard
            self._stop("recording stopped: %s" % e)
            return
        if self.size >= self.max_bytes:
            self._stop("recording stopped at %d MB" % (self.max_bytes // 1000000))

    def close(self):
        """Close the file. More data continues the same recording."""
        f, self._file = self._file, None
        if f is not None:
            try:
                f.close()
            except OSError:
                pass

    def _stop(self, why):
        self.stopped = True
        self.close()
        self.log("hw", "%s  %s" % (self.device.port, why))

    def _open(self):
        if self.path is not None and os.path.exists(self.path):
            self._file = open(self.path, "a", encoding="utf-8", newline="\n")
            return
        d = self.device

        def clean(text):  # macOS puts the serial number in the port name
            return text.replace(d.serial_number, "") if text and d.serial_number else text

        name = re.sub(r"[^A-Za-z0-9]+", "-", os.path.basename(clean(d.port))).strip("-") or "device"
        base = os.path.join(self.folder, "%s-%s" % (name, time.strftime("%Y%m%d-%H%M%S")))
        n = 1
        while self._file is None:
            path = base + ("" if n == 1 else "-%d" % n) + ".jsonl"
            try:
                self._file = open(path, "x", encoding="utf-8", newline="\n")
            except FileExistsError:
                n += 1
        self.path, self._start = path, time.monotonic()
        self._write({"spectra_recording": VERSION, "recorded": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                     "port": clean(d.port), "vid": d.vid, "pid": d.pid, "description": clean(d.description),
                     "manufacturer": clean(d.manufacturer), "product": clean(d.product)})
        self.log("hw", "%s  recording to %s" % (d.port, path))

    def _write(self, obj):
        line = json.dumps(obj) + "\n"
        self._file.write(line)
        self.size += len(line)


def read_header(path):
    """The first line of a recording. Raises ValueError if the file is not one."""
    try:
        with open(path, encoding="utf-8") as f:
            head = json.loads(f.readline(MAX_LINE))
    except (ValueError, RecursionError):
        head = None
    if not isinstance(head, dict) or "spectra_recording" not in head:
        raise ValueError("%s is not a Spectra recording" % path)
    if head["spectra_recording"] != VERSION:
        raise ValueError("%s was made by another version of Spectra" % path)
    out = {k: head[k] if isinstance(head.get(k), str) else None
           for k in ("recorded", "port", "description", "manufacturer", "product")}
    for k in ("vid", "pid"):
        v = head.get(k)
        out[k] = v if type(v) is int and 0 <= v <= 0xFFFF else None
    return out


def entries(path):
    """Yield (seconds, kind, value) for each line after the first: ("baud", speed) or
    ("data", bytes). Damaged lines, such as a last line cut short, are left out."""
    with open(path, encoding="utf-8", errors="replace") as f:
        f.readline(MAX_LINE)
        whole = True
        while line := f.readline(MAX_LINE):
            start, whole = whole, line.endswith("\n")
            if not start or len(line) >= MAX_LINE:
                continue  # part of a line that is too long
            try:
                e = json.loads(line)
                t = float(e["t"])
                if not math.isfinite(t):
                    continue
                if "d" in e:
                    yield t, "data", e["d"].encode("utf-8")
                elif "x" in e:
                    yield t, "data", bytes.fromhex(e["x"])
                elif "baud" in e:
                    yield t, "baud", e["baud"]
            except (ValueError, TypeError, KeyError, AttributeError, OverflowError, RecursionError):
                continue
