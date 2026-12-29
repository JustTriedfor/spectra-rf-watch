"""Bluetooth advert classification and Wi-Fi security labels. No adapter needed."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server"))

import ble_scan  # noqa: E402
import wifi_scan  # noqa: E402


def uuid(short):
    return "0000%04x-0000-1000-8000-00805f9b34fb" % short


class Adverts(unittest.TestCase):
    def test_trackers(self):
        for name, mfr, uuids, sdata, want in (
                ("Find My, away from its owner", {0x004C: b"\x12\x19\x00"}, [], {}, "Find My (separated)"),
                ("Find My, near its owner", {0x004C: b"\x12\x02\x00"}, [], {}, "Find My (near owner)"),
                ("Tile", {}, [uuid(0xFEED)], {}, "Tile"),
                ("SmartTag", {}, [], {uuid(0xFD5A): b"\x00"}, "Samsung SmartTag"),
                ("Google", {}, [], {uuid(0xFEAA): b"\x40\x00"}, "Find My Device (Google)")):
            with self.subTest(name):
                self.assertEqual(ble_scan.classify(None, mfr, uuids, sdata)[:2], ("TRACKER", want))

    def test_kind_from_service_then_name(self):
        self.assertEqual(ble_scan.classify("x", {}, [uuid(0x180D)], {})[0], "WATCH")
        self.assertEqual(ble_scan.classify("Living room lamp", {}, [], {})[0], "LIGHT")

    def test_unknown_vendor_keeps_its_number(self):
        self.assertEqual(ble_scan.classify(None, {0x1234: b"\x00"}, [], {})[2], "0x1234")

    def test_rebuilt_advert(self):
        self.assertEqual(ble_scan.build_adv("ab", None, [uuid(0x180D)], {}, {}).hex(), "03096162" + "03030d18")


class Wifi(unittest.TestCase):
    def test_channels(self):
        for mhz, ch in ((2412, 1), (2437, 6), (2484, 14), (5180, 36), (5825, 165)):
            self.assertEqual(wifi_scan.freq_to_channel(mhz)[0], ch)


if __name__ == "__main__":
    unittest.main()
