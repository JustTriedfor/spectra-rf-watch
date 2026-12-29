"""The serial parsers: each format a board can print, and what damaged input must not do.

Run from the project folder:  python -m unittest discover -s tests
No packages and no hardware needed.
"""
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server"))

from hw.protocols import Sensor, make_parsers  # noqa: E402


class FakeDevice:
    """The few methods of hw.manager's device that the parsers call."""

    def __init__(self):
        self.sensors, self.stats, self.events, self.hello = {}, {}, [], None
        self.parsers = make_parsers()

    def sensor(self, sid, stype, label, source):
        return self.sensors.setdefault(sid, Sensor(sid, stype, label, source))

    def touch(self, sensor):
        sensor.count += 1

    def emit(self, sensor, kind, data, rate_limit=0.1):
        self.events.append((sensor.id, kind, data))

    def set_hello(self, obj):
        self.hello = obj

    def feed(self, *lines):
        """Offer each line to the parsers in order; return the id of the last one that took it."""
        took = None
        for line in lines:
            took = next((p.id for p in self.parsers if p.accept(line, self)), None)
        return took

    def values(self, sid):
        return self.sensors[sid].values


def nmea(body):
    cs = 0
    for ch in body:
        cs ^= ord(ch)
    return "$%s*%02X" % (body, cs)


class Gnss(unittest.TestCase):
    GGA = "GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,"

    def test_position(self):
        d = FakeDevice()
        self.assertEqual(d.feed(nmea(self.GGA)), "nmea")
        v = d.values("gps")
        self.assertAlmostEqual(v["lat"], 48.1173, places=4)
        self.assertAlmostEqual(v["lon"], 11.516667, places=4)
        self.assertEqual((v["sats_used"], v["alt"], v["fix"]), (8, 545.4, 3))

    def test_south_and_west_are_negative(self):
        d = FakeDevice()
        d.feed(nmea("GPRMC,123519,A,0659.500,S,11025.200,W,010.0,084.4,230326,,"))
        v = d.values("gps")
        self.assertLess(v["lat"], 0)
        self.assertLess(v["lon"], 0)
        self.assertEqual((v["speed_kmh"], v["date"]), (18.52, "2026-03-23"))

    def test_bad_checksum_is_counted_and_ignored(self):
        d = FakeDevice()
        self.assertEqual(d.feed("$" + self.GGA + "*00"), "nmea")
        self.assertEqual(d.stats["bad_checksum"], 1)
        self.assertNotIn("gps", d.sensors)

    def test_damaged_numbers_do_not_raise(self):
        d = FakeDevice()
        d.feed("$GPGGA,1,2,N,3,E,x,y,1,2")
        self.assertEqual((d.values("gps")["quality"], d.values("gps")["sats_used"]), (0, 0))

    def test_satellites_from_two_messages(self):
        d = FakeDevice()
        d.feed(nmea("GPGSV,2,1,05,01,40,083,46,02,17,308,41,12,07,344,39,14,22,228,45"), nmea("GPGSV,2,2,05,15,60,100,30"))
        self.assertEqual(d.values("gps")["sats_view"], 5)


class Sweep(unittest.TestCase):
    def test_line(self):
        d = FakeDevice()
        self.assertEqual(d.feed("S,1000,920.0,0.5,4,-110,-90.5,-100,-105"), "rssi_sweep")
        v = d.values("sweep")
        self.assertEqual((v["peak"], v["lo"], v["hi"]), (-90.5, 920.0, 922.0))

    def test_cut_off_line_is_dropped(self):
        d = FakeDevice()
        d.feed("S,1000,920.0,0.5,4,-110,-90")
        self.assertNotIn("sweep", d.sensors)

    def test_json_sweep_without_a_frequency(self):
        d = FakeDevice()
        d.feed('{"type":"rf_sweep","f":null,"step":null,"v":[-100,-90]}')
        self.assertEqual((d.values("sweep")["lo"], d.values("sweep")["hi"]), (0.0, 2.0))


class Json(unittest.TestCase):
    def test_one_line_is_split_by_sensor(self):
        d = FakeDevice()
        self.assertEqual(d.feed('{"temp": 24.5, "hum": 60, "ax": 0.1, "vbat": 3.9}'), "spectra_json")
        self.assertEqual(d.values("env"), {"temp": 24.5, "hum": 60})
        self.assertEqual((d.values("imu"), d.values("power")), ({"ax": 0.1}, {"vbat": 3.9}))

    def test_short_t_is_a_temperature_or_a_type(self):
        d = FakeDevice()
        d.feed('{"type":"env","t":24.5}')
        self.assertEqual(d.values("env"), {"temp": 24.5})

    def test_hello(self):
        d = FakeDevice()
        d.feed('{"spectra":1,"name":"node"}')
        self.assertEqual(d.hello["name"], "node")

    def test_failed_reads_never_reach_the_browser(self):
        """json.dumps writes NaN and Infinity as they are, and a browser's JSON.parse rejects them."""
        for line in ('{"temp": NaN, "hum": 40}', '{"temp": Infinity, "hum": 40}', '{"temp": 1e999, "hum": 40}',
                     '{"type":"env","t":NaN,"hum":40}', '{"type":"env","temp":"nan","hum":40}', "temp=1e999 hum=40"):
            with self.subTest(line):
                d = FakeDevice()
                d.feed(line)
                self.assertEqual(d.values("env")["hum"], 40)
                self.assertNotIsInstance(d.values("env").get("temp"), float)
                json.dumps([d.values("env"), d.events], allow_nan=False)

    def test_a_failed_read_keeps_the_last_good_value(self):
        d = FakeDevice()
        d.feed('{"temp": 24.5}', '{"temp": NaN}')
        self.assertEqual(d.values("env")["temp"], 24.5)


class LoRa(unittest.TestCase):
    def test_reyax(self):
        d = FakeDevice()
        self.assertEqual(d.feed("+RCV=50,5,HELLO,-99,40"), "lora_log")
        self.assertEqual((d.values("lora")["rssi"], d.events[-1][2]["data"]), (-99.0, "HELLO"))

    def test_radiolib_prints_one_packet_over_three_lines(self):
        d = FakeDevice()
        d.feed("[SX1262] Data:\t\tHello #1", "[SX1262] RSSI:\t\t-61.5 dBm", "[SX1262] SNR:\t\t9.25 dB")
        self.assertEqual(d.values("lora"), {"packets": 1, "rssi": -61.5, "snr": 9.25})

    def test_arduino_lora(self):
        d = FakeDevice()
        d.feed("Received packet 'hi' with RSSI -70")
        self.assertEqual((d.values("lora")["rssi"], d.events[-1][2]["data"]), (-70.0, "hi"))


class Text(unittest.TestCase):
    def test_key_value(self):
        d = FakeDevice()
        self.assertEqual(d.feed("temp=24.1 hum=40"), "kv")
        self.assertEqual(d.values("env"), {"temp": 24.1, "hum": 40.0})

    def test_plain_numbers(self):
        d = FakeDevice()
        self.assertEqual(d.feed("1.5, -2, 3"), "plotter")
        self.assertEqual(d.values("plot"), {"ch1": 1.5, "ch2": -2.0, "ch3": 3.0})

    def test_prose_is_not_data(self):
        self.assertIsNone(FakeDevice().feed("Booting, please wait a moment while the radio starts"))

    def test_meshtastic(self):
        d = FakeDevice()
        d.feed("DEBUG | 10:00:00 12 [Router] rx from=0xabcd1234 rssi=-80 snr=5.5")
        self.assertEqual((d.values("mesh")["nodes"], d.values("mesh")["rssi"]), (["abcd1234"], -80.0))


if __name__ == "__main__":
    unittest.main()
