# SPECTRA RF Watch

A browser dashboard for wireless awareness. It looks like an RF monitoring console, with Wi-Fi and Bluetooth LE radars, a spectrum waterfall, event logs, a packet inspector and threat readouts. Each finding comes with plain-language advice on what to do about it.

It has two data sources, switched from the **Source** control at the top:

- **Live sensor:** real Wi-Fi and Bluetooth LE scans from this computer, through a small local Python server.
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

Server options: `--port 8787`, `--host 127.0.0.1`, `--no-wifi`, `--no-ble`.

### Windows: turn on location access

Windows only returns Wi-Fi scan results to apps that have location access. If the dashboard shows a Wi-Fi permission error, open **Settings > Privacy & security > Location** and turn on **Location services** and **Let desktop apps access your location**.

### What is real and what is estimated

| Panel | Live mode |
| --- | --- |
| Wi-Fi radar, contacts, security | Real. Read from the Windows WLAN API (or `nmcli` on Linux): BSSID, SSID, signal, channel, security from the RSN information element, and 802.11 standard. |
| Bluetooth LE radar | Real adverts via [bleak](https://github.com/hbldh/bleak). Device type, vendor and trackers (Find My, Tile, SmartTag, Chipolo, Google Find My Device) come from the advert contents. |
| Radar position | Distance comes from signal strength. **Bearing is not measured**: one antenna cannot tell direction, so each device gets a fixed angle from its address. |
| Spectrum and waterfall | **Estimated** from scan results. There is no SDR, so this is not a real power measurement. |
| Channel load | **Estimated** from how many access points sit on each channel and how loud they are. |
| Frame inspector | Real bytes: Wi-Fi beacon information elements, or the BLE advert rebuilt from its parsed fields. |
| Clients, probe requests, deauth frames | **Not available.** Seeing these needs a Wi-Fi adapter in monitor mode, which Windows does not offer. |

The sensor keeps devices in memory only. Nothing is written to disk.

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
│   └── js/app.js            Live and simulated sources, analysis, canvas rendering
├── server/
│   ├── spectra_server.py    Local sensor: JSON API and static files
│   ├── wifi_scan.py         Wi-Fi scanning (Windows WLAN API, Linux nmcli)
│   ├── ble_scan.py          Bluetooth LE scanning and advert classification
│   └── requirements.txt
├── dist/
│   └── spectra-console.html Single-file, simulated-only snapshot
└── README.md
```

`dist/spectra-console.html` is an older self-contained copy for hosts that take one file. It only has the simulated feed.

## Privacy and safety

- The sensor listens on `127.0.0.1` only and checks the `Host` header, so other machines and web pages cannot read it.
- It only listens. It does not connect to, probe or interfere with any device.
- Scanning nearby networks is passive and legal in most places, but the names and addresses you see belong to other people. Do not publish them.

Fonts are IBM Plex Sans and IBM Plex Mono from Google Fonts. The page respects `prefers-reduced-motion`.
