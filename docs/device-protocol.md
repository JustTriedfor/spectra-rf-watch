# Connecting your own hardware

Spectra listens to every USB serial device it finds and works out what each one is sending. Anything it recognises becomes a panel in the **External devices** cluster, under the radars. The cluster only appears while a device is connected.

How it works:

1. **Find the port.** Every 2 seconds the sensor lists serial ports. The USB ID (VID:PID) names the serial chip, and the board presets in `server/hw/presets.py` list the boards that use it.
2. **Listen.** The port is opened with DTR and RTS held low, so ESP32 and Arduino boards are not reset. Spectra never writes to the port, except to an [ESP-SDR board](#a-real-24-ghz-spectrum-with-esp-sdr) that you name. On USB-UART bridges it tries other baud rates if the text comes out garbled.
3. **Recognise the data.** Each line goes through the protocol parsers in `server/hw/protocols.py`. Whatever matches becomes a sensor, and each sensor type has a panel preset in `assets/js/hw.js`.
4. **Show what is missing.** If the board preset says the hardware has something (a GNSS connector, a battery) that the firmware is not printing, a "Not reported yet" panel says what to print.

Use **Release port** in the device bar before flashing firmware or opening a serial monitor, and **Attach** afterwards.

## Formats Spectra understands

You do not need to change anything if your firmware already prints one of these:

| Format | Example | Becomes |
| --- | --- | --- |
| NMEA 0183 | `$GNGGA,...`, `$GPRMC,...`, `$GPGSV,...`, `$GNGSA,...` | GNSS panel: fix, position, sky plot, signal bars, track |
| RSSI sweep | `S,<millis>,<MHz>,<step MHz>,<n>,<rssi_1>,...,<rssi_n>` | Sweep panel: stitched spectrum, max hold, waterfall, bursts |
| RadioLib output | `[SX1262] Data: ...` then `RSSI:` and `SNR:` lines | LoRa packets panel |
| LoRa.h / Heltec examples | `Received packet 'hello' with RSSI -72` | LoRa packets panel |
| Reyax AT modules | `+RCV=50,5,HELLO,-99,40` | LoRa packets panel |
| Meshtastic | log lines (`INFO  \| ...`) or API frames | Meshtastic panel |
| key=value | `temp=24.1 hum=40 pres=1009` or `ax:0.01, ay:-0.98` | Panel chosen from the key names |
| Plain numbers | `12.5,3.1,-4` (Arduino Serial Plotter style) | Generic chart |
| JSON lines | see below | Any panel |

Key names are matched case-insensitively. Some of the recognised ones:

| Panel | Keys |
| --- | --- |
| IMU | `ax ay az`, `gx gy gz`, `mx my mz`, `roll pitch yaw heading` |
| Environment | `temp`, `hum`, `pres`, `lux`, `gas`, `iaq`, `uv`, `alt` |
| Air quality | `co2`, `voc`, `pm1`, `pm25`, `pm10` |
| Battery | `vbat` (or `bat`, `voltage`), `soc` (or `pct`), `current` (mA), `charging` |
| GNSS | `lat`, `lon`, `alt`, `sats`, `hdop`, `speed`, `course` |
| LoRa | `rssi`, `snr` |

Anything else lands in a generic chart.

## JSON lines (the open format)

One JSON object per line, ending with `\n`. Mixing it with other output is fine.

**Say hello once at boot** (optional, but it names the device and picks the board preset):

```json
{"spectra":1,"name":"Roof node","board":"heltec_v4","fw":"1.4.0"}
```

`board` is a preset id from `server/hw/presets.py`, for example `heltec_v4`, `heltec_v3`, `heltec_tracker`, `lilygo_tbeam`, `lilygo_tbeam_supreme`, `lilygo_t3s3`, `rak4631`, `seeed_t1000e`, `m5stack_core2`.

**Then send readings** in whichever shape is easiest:

```json
{"type":"imu","ax":0.01,"ay":-0.02,"az":0.98,"gx":0.1,"gy":0.0,"gz":-0.2}
{"type":"env","t":24.5,"h":61,"p":1009.2}
{"type":"power","v":4.02,"pct":88}
{"type":"gps","lat":-6.2001,"lon":106.8166,"alt":12,"sats":9,"hdop":0.9}
{"type":"lora_rx","rssi":-71,"snr":8.5,"data":"hello"}
{"type":"rf_sweep","f":903.0,"step":0.2,"v":[-91,-90,-88]}
{"imu":{"ax":0.01,"ay":0,"az":1},"env":{"temp":24.5}}
{"sensor":"probe2","type":"env","label":"Outside probe","temp":18.2}
```

- `type` (or `t` when it is text) picks the panel: `imu`, `env`, `air`, `power`, `gps`, `lora_rx`, `rf_sweep`, `swr`, `trip`, `nav`, `fix_quality`, `generic`. Four types come from the lab firmwares, described in [firmware/README.md](../firmware/README.md):

  | Type | Fields |
  |---|---|
  | `swr` | `swr`, `loss_db`, `rl_db`, `gamma`, `ref_dbm`, `base_dbm`, `sd_db`, `floor_dbm`, `state` |
  | `trip` | `dist_km`, `speed_kmh`, `max_kmh`, `avg_kmh`, `moving_min`, `gain_m`, `loss_m` |
  | `nav` | `dist_m`, `bearing`, `dalt_m`, `eta_min`, `rel_bearing` |
  | `fix_quality` | `cep50_m`, `cep95_m`, `drms2_m`, `vsd_m`, `n`, `hdop`, `ttff_s` |

- In the hello line, `"tx":false` shows a **Receive only** badge, and `"off":["rf_sweep","lora_rx"]` tells the dashboard not to ask for panels the firmware has switched off.
- `sensor` (or `s`) gives the sensor its own id, so two of the same type get two panels.
- `label` sets the panel title.
- A flat object without `type` is sorted by key name.

**When a reading fails,** send the field as `null` or `nan` (what `printf` writes for a failed float). The panel then shows a dash. If you leave the field out, the last value stays on screen, and a stand-in number such as `-999` is shown as a real reading. In a sweep, a failed bin must stay in the list, because its place is its frequency. Lines of type `swr`, `trip`, `nav` and `fix_quality` are complete reports: a field that is missing there also becomes a dash.

## Arduino examples

**Forward a GNSS module's NMEA** (for example an L76K on the Heltec V4's GNSS connector):

```cpp
// GNSS_RX / GNSS_TX: the ESP32 pins wired to the GNSS connector, from your board's pinout
HardwareSerial GNSS(1);
void setup() {
  Serial.begin(115200);
  GNSS.begin(9600, SERIAL_8N1, GNSS_RX, GNSS_TX);   // L76K default is 9600 baud
}
void loop() {
  while (GNSS.available()) Serial.write(GNSS.read());
}
```

**Print IMU and battery readings as JSON:**

```cpp
Serial.printf("{\"type\":\"imu\",\"ax\":%.3f,\"ay\":%.3f,\"az\":%.3f,\"gx\":%.2f,\"gy\":%.2f,\"gz\":%.2f}\n", ax, ay, az, gx, gy, gz);
Serial.printf("{\"type\":\"power\",\"v\":%.3f}\n", vbat);
```

**Print a sweep segment** (the format the Heltec sweep firmware already uses):

```cpp
Serial.printf("S,%lu,%.1f,%.2f,%d", millis(), startMHz, stepMHz, n);
for (int i = 0; i < n; i++) Serial.printf(",%d", rssi[i]);
Serial.print("\n");
```

The sweep panel has a **Freq = start / Freq = centre** switch, because firmware differs on which frequency it prints for a segment.

Keep lines under about 2 KB and send IMU data at 50 Hz or less. Spectra draws at about 25 updates a second per sensor.

## Adding a board preset

Append to `BOARDS` in `server/hw/presets.py`:

```python
{"id": "my_board", "name": "My LoRa tracker", "maker": "Me", "mcu": "ESP32-S3",
 "radio": "SX1262", "band": "915 MHz", "gnss": "L76K", "extras": "BME280",
 "usb": [(0x303A, 0x1001)], "sensors": ["lora_rx", "gps", "env", "power"]},
```

`usb` lists the (VID, PID) pairs it can appear as; `None` as the PID matches any product from that vendor. `sensors` drives the "Not reported yet" hints. If your bridge chip is missing, add it to `USB` in the same file.

## Adding a parser or panel

- **Parser:** write a class with `id`, `name` and `accept(line, dev)` in `server/hw/protocols.py`, and add it to `make_parsers()`. Return `True` once the line is handled. Use `store(dev, type, values)` for readings, and `dev.emit(sensor, kind, data)` for events such as packets.
- **Panel:** add an entry to `PANELS` in `assets/js/hw.js` with `span` (out of 12 columns), `title`, and any of these hooks:
  - `build` creates the DOM.
  - `event` takes samples, packets and sweeps.
  - `update` runs about twice a second with the latest values.
  - `draw` paints canvases.
  - `tick` runs every 300 ms.

## Trying the panels without hardware

```powershell
server\.venv\Scripts\python server\spectra_server.py --demo-device
```

This adds a virtual board that prints made-up GNSS, IMU, LoRa, environment, air-quality and battery lines through the same parsers.

## A real 2.4 GHz spectrum with ESP-SDR

[ESP-SDR](https://github.com/ESPARGOS/esp-sdr) is a separate open-source firmware that turns the Wi-Fi radio of an ESP32 into a radio receiver. With a board running it, Spectra shows a measured spectrum of 2400 to 2484 MHz: Wi-Fi, Bluetooth, Zigbee, microwave ovens and anything else on that band.

1. Put ESP-SDR on the board with its [browser installer](https://espargos.net/espsdr/app/flash.html). This replaces the firmware that is on it. An ESP32-S3 can only send spectra over its built-in USB, as on the Heltec V4. Boards with a separate USB chip, such as the Heltec V3, will not work.
2. Start Spectra with the port: `server\.venv\Scripts\python server\spectra_server.py --esp-sdr COM5`

- The levels are dBFS, decibels below the largest signal the chip can measure. They are not dBm.
- Each sweep joins three views, 40 ms each, and shows the strongest level in each bin. The chip sets its own gain for every view, so levels can jump where two views meet (near 2430 and 2450 MHz) and from one sweep to the next. Very strong signals can overload it and show up at wrong frequencies. The chip analyses only part of what it receives, so it can miss short transmissions.
- Spectra never writes to other boards, but ESP-SDR only answers questions. That is why you have to name its port.
- The driver follows ESP-SDR's published serial protocol. **So far it has only been tested against a simulated board.**

## Recording a board and playing it back

`--record` saves what every USB board sends, and `--replay` plays such a file back as if the board were connected. Use it to send someone a problem they can see for themselves, or to work on a parser or panel without the board.

```powershell
server\.venv\Scripts\python server\spectra_server.py --record captures
server\.venv\Scripts\python server\spectra_server.py --no-serial --replay captures\COM5-20270102-130000.jsonl
```

- Each board gets its own file, which starts when its first data arrives. Recording stops at 100 MB per file.
- The device bar has **Stop** and **Play again** for a recording.
- A recording is plain text, one JSON object per line. `t` is the time in seconds, `d` is text as it arrived, and `x` is hex for bytes that are not text. `baud` marks the moments the port was opened.
- Data received while Spectra is still finding the baud rate can be partly missing.

**Look through a recording before you share it.** If the board has a GNSS receiver, the file shows where you were. It also holds any message, name or password the board printed. The board's USB serial number is left out.
