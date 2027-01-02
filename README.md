# SPECTRA RF Watch

[![Tests](https://github.com/JustTriedfor/spectra-rf-watch/actions/workflows/tests.yml/badge.svg)](https://github.com/JustTriedfor/spectra-rf-watch/actions/workflows/tests.yml)

**[Try the live demo](https://justtriedfor.github.io/spectra-rf-watch/)** (simulated data, nothing to install)

A browser dashboard for wireless awareness. It looks like an RF monitoring console, with Wi-Fi and Bluetooth LE radars, a spectrum waterfall, event logs, a packet inspector and threat readouts. Each finding comes with plain-language advice on what to do about it.

![The dashboard on its simulated feed](docs/dashboard.png)

*Simulated feed: the networks and devices in this picture are made up.*

It has three data sources. The **Source** control at the top switches between live and simulated:

- **Live sensor:** real Wi-Fi and Bluetooth LE scans from this computer, through a small local Python server.
- **External devices:** USB boards such as LoRa radios, GNSS receivers and IMUs, found automatically and shown in their own panels (see below).
- **Simulated:** generated contacts and traffic, for demos and teaching without real equipment.

## Run it with live scanning

You need Python 3.10 or newer. On Windows:

```powershell
py -3.11 -m venv server/.venv
server\.venv\Scripts\python -m pip install -r server/requirements.txt
server\.venv\Scripts\python server/spectra_server.py
```

On Linux:

```sh
python3 -m venv server/.venv
server/.venv/bin/pip install -r server/requirements.txt
server/.venv/bin/python server/spectra_server.py
```

Then open **http://127.0.0.1:8787**. The dashboard starts in live mode when it finds the sensor.

Server options:

| Option | Effect |
| --- | --- |
| `--port 8787`, `--host 127.0.0.1` | Where the dashboard is served |
| `--no-wifi`, `--no-ble` | Start with that scanner off |
| `--no-serial` | Don't look for USB devices |
| `--serial-skip COM5,COM7` | Leave these ports alone |
| `--serial-only COM12` | Use only these ports |
| `--demo-device` | Add a virtual board that shows every device panel |
| `--demo-gps` | Add a virtual Heltec V4 running gps-lab: a walk around a loop with trip, home and accuracy data |
| `--esp-sdr COM5` | This port has an ESP32 running ESP-SDR: show a [measured 2.4 GHz spectrum](docs/device-protocol.md#a-real-24-ghz-spectrum-with-esp-sdr) |
| `--record captures` | Save what each USB board sends to a file in this folder ([how it works](docs/device-protocol.md#recording-a-board-and-playing-it-back)) |
| `--replay FILE` | Play a recording back as if its board were connected |

### Windows: turn on location access

Windows only returns Wi-Fi scan results to apps that have location access. If the dashboard shows a Wi-Fi permission error, open **Settings > Privacy & security > Location** and turn on **Location services** and **Let desktop apps access your location**.

### What is real and what is estimated

| Panel | Live mode |
| --- | --- |
| Wi-Fi radar, contacts, security | Real. Read from the Windows WLAN API (or `nmcli` on Linux): BSSID, SSID, signal, channel, security from the RSN information element, and 802.11 standard. |
| Bluetooth LE radar | Real adverts via [bleak](https://github.com/hbldh/bleak). Device type, vendor and trackers (Find My, Tile, SmartTag, Chipolo, Google Find My Device) come from the advert contents. |
| Radar position | Distance comes from signal strength. **Bearing is not measured**: one antenna cannot tell direction, so each device gets a fixed angle from its address. |
| Spectrum and waterfall | **Estimated** from scan results. There is no SDR, so this is not a real power measurement. For a measured one, add an ESP32 board with `--esp-sdr`. |
| Channel load | **Estimated** from how many access points sit on each channel and how loud they are. |
| Frame inspector | Real bytes: Wi-Fi beacon information elements, or the BLE advert rebuilt from its parsed fields. |
| Clients, probe requests, deauth frames | **Not available.** Seeing these needs a Wi-Fi adapter in monitor mode, which Windows does not offer. |

The sensor keeps devices in memory only. Nothing is written to disk unless you start it with `--record`, which saves what USB boards send. Those files can contain your position.

## External devices

Plug in a USB board and a panel cluster for it appears under the radars. Unplug it and the cluster goes away.

1. The sensor lists serial ports every 2 seconds and matches each USB ID against the board presets. There are 31 boards, among them:
   - **Heltec:** V2, V3, V4, Wireless Tracker
   - **LilyGO:** T-Beam, T-Beam Supreme, T3-S3, T-Deck, T-Echo
   - **Others:** RAK4631, Seeed T1000-E, u-blox receivers, GPS pucks, M5Stack, Arduino, micro:bit

   There are also 31 USB serial chip IDs.
2. It listens without resetting the board, and works out the format of each line: NMEA GNSS, RSSI sweeps, LoRa packet logs, Meshtastic, JSON, key=value or plain numbers.
3. Each thing it finds gets a panel preset:

| Sensor | Panel |
| --- | --- |
| RF sweep | Stitched spectrum with max hold, waterfall, regional band plans, burst detection on quiet channels |
| GNSS | Fix, position, sky plot by constellation, signal bars, track |
| LoRa packets | Packet list, RSSI and SNR chart, packets per minute |
| IMU | Attitude indicator, heading, accelerometer and gyro traces |
| Environment | Temperature, humidity, pressure, dew point, light, gas |
| Air quality | CO2, VOC and particulates, coloured by health bands |
| Battery | Charge gauge (estimated from voltage when needed), voltage, current |
| Antenna SWR | Estimated SWR gauge, return loss, mismatch loss over time (lora-lab) |
| Trip | Speed, distance, moving time, max and average speed, climb and descent, speed chart (gps-lab) |
| Home waypoint | Arrow, distance, bearing, height difference and ETA to the spot saved on the board (gps-lab) |
| GPS accuracy | CEP 50 % and 95 % and 2DRMS circles drawn to scale, how they settle, time to first fix (gps-lab) |
| Meshtastic | Log activity, nodes heard, last RSSI and SNR |
| Anything else | Generic chart and tiles |

Every device also gets a **Serial console** showing each line and which parser took it. The device bar has:
- a **Board** picker, for when one USB ID fits several boards; the choice is remembered
- a **Baud** setting for USB-UART bridges
- **Release port**, which frees the port for flashing or a serial monitor

If the board preset lists hardware the firmware is not printing yet, such as the GNSS on a Heltec V4, a **Not reported yet** panel says what to print to make it appear.

A board running receive-only firmware, such as gps-lab, gets a **Receive only** badge, and the panels it has switched off aren't asked for.

### Heltec V4 firmware

[firmware/](firmware/README.md) has two firmwares for the Heltec WiFi LoRa 32 V4. Ready-to-flash images are on the [Releases](https://github.com/JustTriedfor/spectra-rf-watch/releases) page.

- **lora-lab** (antenna version): spectrum scanner, SWR estimate, LoRa range tester, GNSS and battery. Its BEACON page transmits, so fit a good antenna.
- **gps-lab** (GPS version): track map, way home, trip stats, GPS accuracy, sun times, battery. It has no transmit code at all, so it's safe with no LoRa antenna or one you're unsure of.

Your own firmware can use the open JSON-lines format. [docs/device-protocol.md](docs/device-protocol.md) covers the formats, Arduino examples, and how to add board presets, parsers and panels.

## Run it simulated only

No install needed. Open `index.html` in a browser, or serve the folder:

```sh
python -m http.server
```

## Controls

- **Source:** Simulated or Live sensor. Live is greyed out until the sensor is running.
- **Wi-Fi interface / Bluetooth adapter:** choose which adapter scans, or turn either off. **Refresh** looks for adapters again.
- **Sensitivity sliders:**
  - **Wi-Fi min signal / BLE min signal:** hide contacts weaker than this.
  - **Radar edge:** the signal level at the outer ring of both radars.
  - **Tracker alert after:** how long a tracker must stay in range before it is flagged as following you.
  - **Forget after** (live): how long a device stays in view after it was last heard.
  - **Wi-Fi scan every** (live): time between Wi-Fi scans.
- **Pause / Resume** freezes the dashboard.
- **2.4 GHz / 5 GHz** switches the spectrum band.
- **All / Wi-Fi / BLE / Flagged** filters the contacts table.
- Click any radar dot or table row to open its detail panel.

Slider positions and the chosen source are remembered in the browser.

## What gets flagged

| Flag | Meaning |
| --- | --- |
| Evil twin | The same network name is broadcast both open and secured. |
| Following | A tracker separated from its owner has stayed in range past your threshold. |
| Open / WEP / Legacy WPA | No encryption, or encryption with known weaknesses. |
| Hidden | The network hides its name, which does not make it private. |
| Tracker | A tracker passed by briefly. |
| BLE flood (live) | A burst of new random Bluetooth addresses, the pattern of pairing pop-up spam tools. |

The simulated feed also shows deauth bursts, probe leaks, an insecure smart lock and an advert flood.

## Project structure

```
spectra-rf-watch/
├── index.html               Page markup
├── assets/
│   ├── css/styles.css       Layout, theme tokens and panel styles
│   ├── js/app.js            Live and simulated sources, analysis, canvas rendering
│   └── js/hw.js             External device cluster and panel presets
├── server/
│   ├── spectra_server.py    Local sensor: JSON API and static files
│   ├── wifi_scan.py         Wi-Fi scanning (Windows WLAN API, Linux nmcli)
│   ├── ble_scan.py          Bluetooth LE scanning and advert classification
│   ├── hw/
│   │   ├── manager.py       USB serial discovery and readers
│   │   ├── protocols.py     Format parsers (NMEA, sweeps, LoRa logs, JSON...)
│   │   ├── recording.py     Recordings of what a board sent
│   │   ├── espsdr.py        Driver for boards running ESP-SDR
│   │   └── presets.py       Board and USB chip presets
│   └── requirements.txt
├── firmware/
│   ├── heltec_v4_lora_lab/  Heltec V4 antenna version: scanner, SWR estimate, range test
│   └── heltec_v4_gps_lab/   Heltec V4 GPS version: receive only, no transmit code
├── docs/
│   └── device-protocol.md   Formats and how to add your own hardware
├── tests/                   Parser, recording, panel and scan tests
├── dist/
│   └── spectra-console.html Single-file, simulated-only snapshot
└── README.md
```

`dist/spectra-console.html` is an older self-contained copy for hosts that take one file. It only has the simulated feed.

## Tests

```sh
python -m unittest discover -s tests
node --test tests/panels.test.js
```

They cover the device parsers and the Bluetooth and Wi-Fi classification. No packages, adapter or board needed. GitHub Actions runs them on every push and also compiles both firmwares.

## Privacy and safety

- The sensor listens on `127.0.0.1` only and checks the `Host` header, so other machines and web pages cannot read it.
- It only listens. It does not connect to, probe or interfere with any device, and never writes to serial ports.
- Scanning nearby networks is passive and legal in most places, but the names and addresses you see belong to other people. Do not publish them.

Fonts are IBM Plex Sans and IBM Plex Mono from Google Fonts. The page respects `prefers-reduced-motion`.

## License

MIT, see [LICENSE](LICENSE).
