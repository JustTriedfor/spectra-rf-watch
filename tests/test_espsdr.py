"""The ESP-SDR driver against a pretend board. Nothing here has touched a real one.

Run from the project folder:  python -m unittest discover -s tests
"""
import os
import sys
import tempfile
import time
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, os.path.join(os.path.dirname(HERE), "server")]

from fake_esp_sdr import FakeBoard  # noqa: E402
from hw import manager  # noqa: E402
from hw.espsdr import CENTRES, LOW, STEP, EspSdr, ProtocolError  # noqa: E402


def tone(mhz, db=-20):
    return lambda f: db if abs(f - mhz) < STEP / 2 else -80


def connected(board):
    radio = EspSdr(board)
    radio.connect(timeout=1)
    return radio


class Driver(unittest.TestCase):
    def test_a_tone_appears_at_its_frequency_and_level(self):
        for mhz in (2400.5, 2412, 2420, 2439, 2440, 2441, 2452.03125, 2464, 2480, 2483):
            levels = connected(FakeBoard(tone(mhz))).sweep()
            peak = max(range(len(levels)), key=lambda i: levels[i])
            self.assertAlmostEqual(LOW + peak * STEP, mhz, delta=STEP / 2 + 1e-9)
            self.assertAlmostEqual(levels[peak], -20, delta=0.3)
            self.assertLessEqual(sum(x > -70 for x in levels), 2, mhz)

    def test_the_sweep_has_no_gaps(self):
        levels = connected(FakeBoard(lambda f: -60)).sweep()
        self.assertEqual(len(levels), 538)
        self.assertTrue(all(abs(x + 60) < 0.3 for x in levels))

    def test_connecting_while_the_board_is_still_talking(self):
        board = FakeBoard(tone(2412))
        board.out += b"boot: hello\r\nSPC1" + bytes(range(256)) * 5
        self.assertEqual(connected(board).name, "S3SDR")

    def test_a_damaged_spectrum_is_dropped(self):
        board = FakeBoard(tone(2412))

        def damage(body):
            body[300] ^= 255                     # first spectrum: one wrong byte
            return body[:544] + b"SPxSPC1" + body[544:]  # and rubbish before the second
        board.damage = damage
        levels = connected(board).sweep()
        self.assertAlmostEqual(max(levels), -20, delta=0.3)
        self.assertLessEqual(sum(x > -70 for x in levels), 2)

    def test_what_goes_wrong_is_said(self):
        other = types.SimpleNamespace(read=lambda n: b"temp=1\r\n", write=lambda d: None)
        with self.assertRaisesRegex(ProtocolError, "no ESP-SDR|does not answer"):
            EspSdr(other).connect(timeout=0.2)
        small = FakeBoard(info={"profiles": [[16000000, 6, 512, 1, 8, 1]]})
        with self.assertRaisesRegex(ProtocolError, "80 MHz"):
            connected(small)
        lost = FakeBoard()
        lost.damage = lambda body: b""
        with self.assertRaisesRegex(ProtocolError, "no spectrum"):
            connected(lost).sweep()

    def test_an_empty_answer_is_an_error_not_a_crash(self):
        board = FakeBoard(name="")
        board.say = lambda text: board.out.extend(text.strip().removeprefix("6 burst 16380").encode() + b"\n")
        with self.assertRaises(ProtocolError):
            connected(board)

    def test_stopping_in_the_middle_of_a_spectrum_gives_the_board_back(self):
        board, stop = FakeBoard(), []
        radio = EspSdr(board, lambda: bool(stop))
        radio.connect()
        board.endless = True
        read = board.read

        def read_and_stop(size):
            stop.append(1)
            return read(size)
        board.read = read_and_stop
        with self.assertRaises(ProtocolError):
            radio.spectrum(2440)
        radio.release()
        self.assertFalse(board.running)
        self.assertEqual(board.commands[-1], "RELEASE")

    def test_it_only_sends_receive_commands(self):
        board = FakeBoard()
        radio = connected(board)
        radio.sweep()
        radio.release()
        self.assertLessEqual({c.split()[0] for c in board.commands},
                             {"SYNC", "INFO", "CAPS", "SPECINFO?", "BANDWIDTH", "FREQ", "SPEC", "RELEASE"})
        self.assertEqual([c for c in board.commands if c.startswith("FREQ")], ["FREQ %d" % c for c in CENTRES])


class InTheServer(unittest.TestCase):
    def run_board(self, board, **kw):
        mgr = manager.HwManager(lambda tag, msg: None, enabled=False, **kw)
        p = types.SimpleNamespace(device="COM5", vid=0x303A, pid=0x1001, serial_number="X", description="Board", manufacturer=None, product=None)
        d = manager.EspSdrDevice(mgr, p)
        d.ser = board
        sent, feed = [], d._feed

        def stop_after_two(chunk, now):
            feed(chunk, now)
            sent.append(chunk)
            if len(sent) == 3:
                d.stop_evt.set()
        d._feed = stop_after_two
        d._read_loop()
        d.stop()
        return mgr, d

    def test_sweeps_reach_the_panel_and_a_recording(self):
        with tempfile.TemporaryDirectory() as folder:
            board = FakeBoard(tone(2437))
            mgr, d = self.run_board(board, record=folder)
            sweeps = [e["data"] for e in mgr.events if e["kind"] == "sweep"]
            self.assertEqual((len(sweeps), sweeps[0]["unit"], sweeps[0]["step"]), (2, "dBFS", STEP))
            self.assertEqual(d.hello["name"], "ESP-SDR (S3SDR)")
            self.assertEqual(board.commands[-1], "RELEASE")
            mgr2 = manager.HwManager(lambda tag, msg: None, enabled=False, replay=[d.recorder.path])
            mgr2.start()
            next(iter(mgr2.devices.values())).thread.join(10)
            self.assertEqual([e["data"] for e in mgr2.events if e["kind"] == "sweep"], sweeps)

    def test_only_a_port_that_was_named_is_written_to(self):
        ports = [types.SimpleNamespace(device=x, vid=0x303A, pid=0x1001, serial_number=x, description=x, manufacturer=None, product=None, hwid="USB")
                 for x in ("COM5", "COM6")]
        old = manager.list_ports
        manager.list_ports = types.SimpleNamespace(comports=lambda: ports)
        self.addCleanup(setattr, manager, "list_ports", old)
        mgr = manager.HwManager(lambda tag, msg: None, enabled=False, esp_sdr=["com5"])
        mgr.released = {manager.Device(mgr, p).key for p in ports}  # so that nothing is opened
        mgr.scan()
        self.assertEqual({k: type(d).__name__ for k, d in mgr.devices.items()}, {"COM5": "EspSdrDevice", "COM6": "Device"})


if __name__ == "__main__":
    unittest.main()
