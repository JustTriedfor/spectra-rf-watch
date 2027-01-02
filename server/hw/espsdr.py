"""Talks to an ESP32 running ESP-SDR, and turns its spectra into 2.4 GHz sweeps.

ESP-SDR (https://github.com/ESPARGOS/esp-sdr) makes the Wi-Fi radio of an ESP32 a
radio scanner. This is a separate client for its documented serial
protocol; none of its code is used here.

The board measures about 50 MHz at a time, so three views are joined into one sweep
of 2400-2484 MHz. The board removes the signal exactly at the centre of each view, so
the views overlap and that gap is filled from a neighbour.

Levels are dBFS: decibels below the largest signal the chip can measure. They are not
dBm, because the gain of the chip is not calibrated.
"""
import json
import math
import time
import zlib

CENTRES = (2420, 2440, 2460)  # MHz, a whole number of bins apart
LOW, HIGH = 2400.0, 2484.0    # MHz
REACH = 25.0                  # MHz used on each side of a centre: beyond it the chip's filter fades
STEP = 0.15625                # MHz per bin
GAP = 3                       # bins next to the centre that are not used
DWELL_MS = 40                 # time spent on each view
FULL_SCALE = 20 * math.log10(16384)  # a full-scale tone after the Hann window


class ProtocolError(Exception):
    pass


class EspSdr:
    """The serial protocol. port needs read(size) with a timeout, write(data) and close()."""

    def __init__(self, port, stopped=lambda: False):
        self.port, self.stopped = port, stopped
        self.buf = bytearray()
        self.name = None
        self.measuring = False
        self.profile = None

    def _more(self, deadline):
        if self.stopped():
            raise ProtocolError("stopped")
        data = self.port.read(4096)
        if not data and time.monotonic() > deadline:
            raise ProtocolError("the board does not answer")
        self.buf += data

    def _line(self, deadline):
        while b"\n" not in self.buf:
            if len(self.buf) > 65536:
                raise ProtocolError("the board sends something else")
            self._more(deadline)
        line, _, rest = bytes(self.buf).partition(b"\n")
        self.buf = bytearray(rest)
        return line.decode("ascii", "replace").strip()

    def command(self, text, timeout=3):
        self.port.write(text.encode("ascii") + b"\n")
        reply = self._line(time.monotonic() + timeout)
        if reply.startswith("ERR"):
            raise ProtocolError("%s: %s" % (text.split()[0], reply))
        return reply

    def connect(self, timeout=6):
        """Get in step with the board, which may be starting up or still sending a spectrum."""
        end = time.monotonic() + timeout
        nonce = time.time_ns()
        while True:
            nonce += 1
            want = b"SYNC %d" % nonce  # the firmware takes numbers only
            self.port.write(b"\n" + want + b"\n")
            again = time.monotonic() + 1
            while want not in self.buf and time.monotonic() < again:
                self._more(end)
                del self.buf[:-65536]
            if want in self.buf:
                del self.buf[:self.buf.index(want)]
                self._line(end)
                break
            if time.monotonic() > end:
                raise ProtocolError("no ESP-SDR firmware answers on this port")
        self.name = self.command("INFO").partition(" ")[0]
        if not self.name:
            raise ProtocolError("unexpected answer to INFO")
        if "SPECCAPS" not in self.command("CAPS").split():
            raise ProtocolError("this ESP-SDR firmware is too old: it cannot send spectra")
        info = self.command("SPECINFO?")
        try:
            profiles = json.loads(info.partition(" ")[2])["profiles"]
            self.profile = next(p for p in profiles if p[0] == 80000000 and p[2] == 512)
        except StopIteration:
            raise ProtocolError("this chip cannot measure 80 MHz at a time") from None
        except (ValueError, KeyError, TypeError, IndexError):
            raise ProtocolError("unexpected answer: %s" % info[:80]) from None
        self.command("BANDWIDTH 0")

    def spectrum(self, mhz, ms=DWELL_MS):
        """The strongest level seen in each bin while listening around mhz: a list of 0.5 dB codes."""
        self.command("FREQ %d" % mhz)
        rate, code, bins, stride, units = self.profile[:5]
        self.measuring = True
        start = self.command("SPEC %d %d %d 1 %d %d" % (ms, stride, units, code, bins)).split()
        if start[:3] != ["SPEC", str(bins), str(rate)]:
            raise ProtocolError("unexpected answer: %s" % " ".join(start)[:80])
        best = None
        end = time.monotonic() + ms / 1000 + 3
        size = 28 + bins + 4
        while True:
            head = bytes(self.buf[:7])
            if head.startswith(b"SPC1"):
                if len(self.buf) >= size:
                    frame = bytes(self.buf[:size])
                    if zlib.crc32(frame[:-4]) != int.from_bytes(frame[-4:], "little"):
                        del self.buf[:1]  # damaged: look for the next frame
                        continue
                    del self.buf[:size]
                    codes = frame[28:-4]
                    best = codes if best is None else bytes(map(max, best, codes))
                    continue
            elif head == b"SPECEND":
                if b"\n" in self.buf:
                    report = self._line(end).split()
                    self.measuring = False
                    if report[1:2] != ["0"]:
                        raise ProtocolError("the board stopped measuring: %s" % " ".join(report)[:80])
                    if best is None:
                        raise ProtocolError("the board sent no spectrum")
                    return list(best)
            elif not any(m.startswith(head) for m in (b"SPC1", b"SPECEND")):
                del self.buf[:1]
                continue
            self._more(end)
            if time.monotonic() > end:
                raise ProtocolError("the spectrum did not end")

    def sweep(self):
        return join({mhz: self.spectrum(mhz) for mhz in CENTRES})

    def release(self):
        """Give the board back. While it measures, whatever is sent only means "stop"."""
        try:
            if self.measuring:
                self.port.write(b"\n")
                end = time.monotonic() + 1
                while b"SPECEND" not in self.buf and time.monotonic() < end:
                    self.buf += self.port.read(4096)
                self.measuring = False
            self.port.write(b"RELEASE\n")
        except Exception:  # the port may be gone already
            pass


def join(views):
    """One list of dBFS levels from LOW to HIGH out of {centre MHz: codes}. Level i is
    measured around LOW + i * STEP and comes from the nearest usable centre."""
    out = []
    for i in range(round((HIGH - LOW) / STEP)):
        level = None
        for centre in sorted(views, key=lambda c: abs(LOW + i * STEP - c)):
            codes = views[centre]
            k = round((LOW + i * STEP - centre) / STEP)
            if GAP < abs(k) <= REACH / STEP:
                code = codes[-k % len(codes)]  # the board's frequency axis runs backwards
                level = round(code / 2 - FULL_SCALE, 1)
                break
        out.append(level)
    return out


def sweep_line(levels):
    """The sweep in Spectra's own JSON format, so that it is parsed, shown and recorded like any other."""
    return json.dumps({"type": "rf_sweep", "sensor": "wifi_band", "label": "2.4 GHz spectrum", "unit": "dBFS",
                       "f": LOW - STEP / 2, "step": STEP, "v": levels}, separators=(",", ":"))
