"""Recording what a board sends and playing it back, and what the server may hand out.

Run from the project folder:  python -m unittest discover -s tests
No packages and no hardware needed.
"""
import json
import os
import sys
import tempfile
import threading
import time
import types
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server"))

import spectra_server  # noqa: E402
from hw import manager  # noqa: E402
from hw.recording import Recorder, entries, read_header  # noqa: E402

CHUNKS = [
    b'{"spectra":1,"name":"Roof node","board":"heltec_v4"}\r\ntemp=24.1 hu',       # a line in two pieces
    b"m=40 pres=1009\r\n$GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,*47\r\n",
    b"[SX1262] Data:\t\thello \xc3", b"\xa9\r\n[SX1262] RSSI:\t\t-72.00 dBm\r\n",     # a character in two pieces
    b"[SX1262] SNR:\t\t9.50 dB\r\n", b"\x94\xc3\x00\x04abcd\n",                     # a Meshtastic frame
    b"temp=nan hum=41\r\nhalf a li",
]


class FakePort:
    """A serial port that delivers the given pieces and then stops the device."""

    def __init__(self, device, chunks):
        self.device, self.chunks = device, list(chunks)

    def read(self, _size):
        if self.chunks:
            return self.chunks.pop(0)
        self.device.stop_evt.set()
        return b""


class Recording(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = tmp.name
        self.logs = []

    def manager(self, **kw):
        return manager.HwManager(lambda tag, msg: self.logs.append(msg), enabled=False, **kw)

    def board(self, mgr, port="COM5", vid=0x303A):
        d = manager.Device(mgr, types.SimpleNamespace(device=port, vid=vid, pid=0x1001, serial_number="SECRET-123",
                                                      description="Board", manufacturer="Maker", product=None))
        self.addCleanup(d.stop)
        return d

    def listen(self, d, chunks):
        d.stop_evt.clear()
        d.ser = FakePort(d, chunks)
        d._read_loop()

    def write(self, *lines, name="r.jsonl"):
        path = os.path.join(self.folder, name)
        with open(path, "w", encoding="utf-8") as f:
            f.write("\n".join(x if isinstance(x, str) else json.dumps(x) for x in lines))
        return path

    def play(self, path):
        mgr = self.manager(replay=[path])
        mgr.start()
        d = next(iter(mgr.devices.values()))
        self.addCleanup(d.stop)
        d.thread.join(10)
        self.assertEqual(d.state, "ended")
        return mgr, d

    @staticmethod
    def seen(mgr, d):
        """Everything the dashboard shows that does not depend on the clock."""
        return {"sensors": {k: (s.type, s.label, s.values, s.count) for k, s in d.sensors.items()},
                "protocols": d.protocols, "hello": d.hello, "bytes": d.bytes, "stats": d.stats,
                "lines": [e["data"] for e in mgr.events if e["kind"] == "line"]}

    def test_playback_shows_what_the_board_showed(self):
        mgr = self.manager(record=self.folder)
        d = self.board(mgr)
        self.listen(d, CHUNKS)
        live = self.seen(mgr, d)
        d.stop()
        self.assertTrue({"gps", "env"} <= {s[0] for s in live["sensors"].values()})
        self.assertEqual(live["protocols"]["meshtastic"], 1)
        self.assertEqual([v for _, kind, v in entries(d.recorder.path) if kind == "data"], CHUNKS)
        mgr2, r = self.play(d.recorder.path)
        self.assertEqual(self.seen(mgr2, r), live)
        self.assertEqual((r.vid, r.pid, r.description, r.candidates), (d.vid, d.pid, d.description, d.candidates))

    def test_playing_again_starts_afresh(self):
        path = self.write({"spectra_recording": 1}, {"t": 0, "d": "temp=1\n"})
        mgr, d = self.play(path)
        once = self.seen(mgr, d)
        mgr.events.clear()
        mgr.command({"id": d.id, "action": "attach"})
        d.thread.join(10)
        self.assertEqual(self.seen(mgr, d), once)

    def test_nothing_is_written_unless_asked(self):
        d = self.board(self.manager())
        self.listen(d, CHUNKS)
        self.assertIsNone(d.recorder)
        self.assertEqual(os.listdir(self.folder), [])

    def test_serial_number_is_left_out(self):
        d = self.board(self.manager(record=self.folder))
        self.listen(d, CHUNKS)
        d.stop()
        with open(d.recorder.path, encoding="utf-8") as f:
            self.assertNotIn("SECRET", f.read())
        d = self.board(self.manager(record=self.folder), "/dev/cu.usbmodemSECRET-1231")  # as macOS names ports
        self.listen(d, CHUNKS)
        d.stop()
        self.assertNotIn("SECRET", d.recorder.path)
        with open(d.recorder.path, encoding="utf-8") as f:
            self.assertNotIn("SECRET", f.read())

    def test_a_silent_board_makes_no_file(self):
        d = self.board(self.manager(record=self.folder))
        self.listen(d, [])
        self.assertEqual(os.listdir(self.folder), [])

    def test_reopened_port_goes_on_in_the_same_file_without_joining_half_lines(self):
        mgr = self.manager(record=self.folder)
        d = self.board(mgr)
        self.listen(d, [b"temp=1\ntemp=99"])
        d.stop()
        self.listen(d, [b"9\ntemp=3\n"])
        d.stop()
        self.assertEqual(len(os.listdir(self.folder)), 1)
        mgr2, r = self.play(d.recorder.path)
        self.assertEqual(self.seen(mgr2, r), self.seen(mgr, d))
        self.assertEqual([x["text"] for x in self.seen(mgr2, r)["lines"]], ["temp=1", "9", "temp=3"])

    def test_wrong_baud_rate_still_moves_on(self):
        d = self.board(self.manager(record=self.folder), vid=0x10C4)
        first = d.baud
        self.listen(d, [b"\xff\x00\xfe" * 100])
        self.assertEqual((d.state, d.bytes), ("baud", 300))
        self.assertNotEqual(d.baud, first)
        self.listen(d, [b"temp=1\n"])
        self.assertEqual([v for _, kind, v in entries(d.recorder.path) if kind == "baud"], [d.baud])

    def test_two_boards_never_share_a_file(self):
        mgr = self.manager(record=self.folder)
        boards = [self.board(mgr, "/dev/ttyUSB0") for _ in range(3)]
        for d in boards:
            self.listen(d, [b"temp=1\n"])
            d.stop()
        self.assertEqual(len(os.listdir(self.folder)), 3)

    def test_recording_stops_at_the_limit(self):
        d = self.board(self.manager())
        rec = d.recorder = Recorder(self.folder, d, d.mgr.log, max_bytes=1000)
        for _ in range(100):
            rec.data(b"x" * 100)
        self.assertLess(os.path.getsize(rec.path), 1300)
        self.assertTrue(any("recording stopped" in m for m in self.logs))

    def test_a_failing_disk_does_not_stop_the_board(self):
        mgr = self.manager(record=os.path.join(self.folder, "missing"))
        d = self.board(mgr)
        self.listen(d, CHUNKS)
        self.assertIn("gps", {s.type for s in d.sensors.values()})
        self.assertEqual(sum("recording stopped" in m for m in self.logs), 1)

    def test_playback_keeps_the_timing(self):
        path = self.write({"spectra_recording": 1}, {"t": 0, "d": "temp=1\n"}, {"t": 0.6, "d": "temp=2\n"})
        start = time.monotonic()
        mgr, _ = self.play(path)
        self.assertGreaterEqual(time.monotonic() - start, 0.6)
        a, b = [e["t"] for e in mgr.events if e["kind"] == "line"]
        self.assertAlmostEqual(b - a, 0.6, delta=0.25)

    def test_stop_interrupts_a_long_wait(self):
        path = self.write({"spectra_recording": 1}, {"t": 1e300, "d": "temp=1\n"})
        mgr = self.manager(replay=[path])
        mgr.start()
        d = next(iter(mgr.devices.values()))
        thread = d.thread
        mgr.command({"id": d.id, "action": "release"})
        self.assertFalse(thread.is_alive())
        self.assertEqual(d.state, "released")

    def test_damaged_lines_are_skipped(self):
        path = self.write({"spectra_recording": 1, "vid": "x", "pid": -4, "description": ["?"]},
                          {"t": 0, "d": "temp=1\n"}, "", "nonsense", "[1]", "null", {"d": "x"}, {"t": "NaN", "d": "x"},
                          '{"t": Infinity, "d": "x"}', {"t": 0, "d": 5}, {"t": 0, "x": "zz"}, {"t": [], "d": ""},
                          '{"t": 0, "d": "\\ud800"}', "[" * 100000, {"t": 0, "d": "temp=2\n"}, '{"t": 0, "d": "tem')
        mgr, d = self.play(path)
        self.assertEqual([x["text"] for x in self.seen(mgr, d)["lines"]], ["temp=1", "temp=2"])
        self.assertEqual((d.vid, d.pid, d.description), (None, None, "Recording"))

    def test_a_huge_line_is_skipped(self):
        path = self.write({"spectra_recording": 1}, {"t": 0, "d": "temp=1\n" * 20000}, {"t": 0, "d": "temp=2\n"})
        mgr, d = self.play(path)
        self.assertEqual([x["text"] for x in self.seen(mgr, d)["lines"]], ["temp=2"])

    def test_the_largest_piece_a_port_can_deliver_fits(self):
        for chunk in (b"\x00" * 4096, b"\xff" * 4096, "é".encode() * 2048):
            d = self.board(self.manager(record=self.folder))
            d.recorder.data(chunk)
            d.stop()
            self.assertEqual([v for _, _, v in entries(d.recorder.path)], [chunk])

    def test_a_deleted_recording_starts_again_as_a_whole_file(self):
        d = self.board(self.manager(record=self.folder))
        d.recorder.data(b"temp=1\n")
        d.stop()
        os.remove(d.recorder.path)
        d.recorder.data(b"temp=2\n")
        d.stop()
        read_header(d.recorder.path)
        self.assertEqual([v for _, _, v in entries(d.recorder.path)], [b"temp=2\n"])

    def test_other_files_are_refused(self):
        for first in ("", "hello", "[]", "{}", '{"spectra_recording": 2}', "[" * 100000):
            with self.assertRaises(ValueError):
                read_header(self.write(first))
        path = os.path.join(self.folder, "binary")
        with open(path, "wb") as f:
            f.write(b"\xff\xfe\x00")
        with self.assertRaises(ValueError):
            read_header(path)

    def test_same_recording_twice_gives_two_devices(self):
        path = self.write({"spectra_recording": 1}, {"t": 0, "d": "temp=1\n"})
        mgr = self.manager(replay=[path, path])
        mgr.start()
        self.assertEqual(len(mgr.devices), 2)
        for d in mgr.devices.values():
            d.thread.join(10)


class ServedFiles(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), spectra_server.Handler)
        cls.server.daemon_threads = True
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def status(self, path, method="GET"):
        c = HTTPConnection("127.0.0.1", self.server.server_port, timeout=10)
        self.addCleanup(c.close)
        c.request(method, path)
        return c.getresponse().status

    def test_the_page_loads(self):
        for path in ("/", "/index.html", "/index.html?x=1", "/assets/js/app.js", "/assets/js/hw.js", "/assets/css/styles.css"):
            self.assertEqual(self.status(path), 200, path)

    def test_recordings_and_source_are_not_served(self):
        for path in ("/captures/", "/captures/a.jsonl", "/README.md", "/tests/", "/server/spectra_server.py",
                     "/%73erver/spectra_server.py", "/assets/../server/spectra_server.py", "//server/spectra_server.py",
                     "/.git/config", "/%2egit/config", "/assets/%2e%2e/README.md", "/nul", "/assets/nul"):
            for method in ("GET", "HEAD"):
                self.assertEqual(self.status(path, method), 404, path)


if __name__ == "__main__":
    unittest.main()
