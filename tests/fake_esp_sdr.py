"""A pretend ESP-SDR board, written from the protocol description in the ESP-SDR project
(docs/protocol.md and docs/spectrum.md). Used by the tests, and to try the panel without a board."""
import json
import math
import random
import struct
import time
import zlib


def quiet(mhz):
    return -78 + random.gauss(0, 1.2)


def busy_room(mhz):
    """Noise, Wi-Fi on channels 1, 6 and 11 that comes and goes, and a narrow steady signal at 2475 MHz."""
    level = quiet(mhz)
    for centre, strength, share in ((2412, -38, .8), (2437, -52, .6), (2462, -46, .7)):
        edge = abs(mhz - centre)
        if edge < 11 and int(time.time() * 7 + centre) % 10 < share * 10:
            level = max(level, strength - (0 if edge < 8.3 else (edge - 8.3) * 11) + random.gauss(0, 2))
    return max(level, -30 - 60 * abs(mhz - 2475))


class FakeBoard:
    """level(MHz) gives the strength in dBFS. It answers only what the real firmware documents."""

    def __init__(self, level=quiet, real_time=False, name="S3SDR", info=None):
        self.level, self.real_time, self.name = level, real_time, name
        self.out, self.partial, self.commands = bytearray(), b"", []
        self.mhz, self.closed = 2442, False
        self.info = info or {"continuous": True, "transports": ["USB"],
                             "profiles": [[80000000, 0, 256, 4, 8, 1], [80000000, 0, 512, 2, 8, 1], [16000000, 6, 512, 1, 8, 1]]}
        self.damage = None  # a function that may change the bytes of one spectrum

    def read(self, size):
        if not self.out:
            time.sleep(0.002)
        data = bytes(self.out[:size])
        del self.out[:size]
        return data

    def close(self):
        self.closed = True

    def write(self, data):
        *lines, self.partial = (self.partial + data).split(b"\n")
        for line in lines:
            if line:
                self.commands.append(line.decode())
                self.answer(line.decode())

    def say(self, text):
        self.out += text.encode() + b"\n"

    def answer(self, line):
        word, *args = line.split()
        if word == "SYNC":
            self.say(line)
        elif word == "INFO":
            self.say(self.name + " 6 burst 16380")
        elif word == "CAPS":
            self.say("CAPS SPEC SPECN SPECCAPS SPECSTAT DCT CAPPHASE")
        elif word == "TRANSPORT?":
            self.say("TRANSPORT USB 0")
        elif word == "SPECINFO?":
            self.say("SPECINFO " + json.dumps(self.info, separators=(",", ":")))
        elif word in ("BANDWIDTH", "RELEASE"):
            self.say("OK")
        elif word == "FREQ":
            self.mhz = int(args[0])
            self.say("OK")
        elif word == "SPEC":
            self.spectrum(*map(int, args))
        else:
            self.say("ERR unknown")

    def spectrum(self, ms, _stride, units, detector, code, bins, stats=0):
        rate = next(p[0] for p in self.info["profiles"] if p[1] == code and p[2] == bins)
        self.say("SPEC %d %d %d %d" % (bins, rate, units, self.mhz))
        if self.real_time:
            time.sleep(ms / 1000)
        body = bytearray()
        for n in range(3):
            codes = bytearray(bins)
            for k in range(bins):
                offset = k if k < bins // 2 else k - bins
                db = self.level(self.mhz - offset * rate / bins / 1e6)
                codes[k] = max(0, min(255, round(2 * (db + 20 * math.log10(16384))))) if abs(offset) > 1 else 0
            frame = struct.pack("<4sIQIHBBHBB", b"SPC1", n, n * 65536, 65536, 20, detector, 33, 0, bins.bit_length() - 1, 2) + codes
            body += frame + zlib.crc32(frame).to_bytes(4, "little")
        if stats:
            frame = struct.pack("<4s4HIIIIHHI", b"SPS1", 300, 700, 40, 3, 90000, 60000, 0, 0, 10, 0, 6000)
            body += frame + zlib.crc32(frame).to_bytes(4, "little")
        self.out += self.damage(body) if self.damage else body
        self.say("SPECEND 0 0 24 24 %d 0 1000 3 0 0 60 0" % (ms * 1000))
