# SPECTRA RF Watch

A browser dashboard for cyber-awareness training. It looks like a live RF monitoring console, with Wi-Fi and Bluetooth LE radars, a spectrum waterfall, event logs, a packet inspector and threat readouts. Each finding comes with plain-language advice on what to do about it.

**All data is simulated.** The page does not scan anything. It generates realistic-looking contacts and traffic in the browser so you can demo or teach common wireless risks without real equipment.

## What it shows

| Panel | What it does |
| --- | --- |
| Wi-Fi radar | Sweeping radar of access points and clients. Click a dot to inspect it. |
| Spectrum | Live trace and waterfall for 2.4 GHz or 5 GHz, with a hover cursor showing frequency, level and channel. |
| Bluetooth LE radar | Wearables, beacons, phones, smart-home devices and trackers. |
| Event stream | Beacons, probe requests, BLE adverts and IDS hits as they happen. |
| Contacts | Filterable table of every device, sorted by risk. |
| Threats | Evil twin, deauth bursts, trackers, open networks, BLE spam and more. |
| Channel load | Airtime per channel across both bands. |
| Telemetry | Frames/s, adverts/s, deauths/min, noise floor and more, with sparklines. |
| Frame inspector | Hex dump of 802.11 frames with header, SSID and RSN bytes highlighted. |
| Analyst shell | A terminal that types out commands and their results. |
| Exposure index | Overall risk score with recommended actions. |
| Traffic mix | Frame types, access-point security and MAC randomisation. |
| Contact detail | Address, vendor, security, bearing, signal history and why the device matters. |

## Scenarios included

- **Evil twin:** an open copy of `Office_Corp` with a cloned BSSID, louder than the real one
- **Tracker following:** an unknown tag that stays in range while other devices come and go
- **Deauth bursts:** forced disconnects aimed at the real access point's clients
- **BLE advert flood:** rotating fake devices that trigger pairing pop-ups
- **Weak security:** open networks, a WEP camera, a smart lock without pairing authentication
- **Probe leaks:** phones calling out the names of networks they have saved

## Run it

There is no build step and nothing to install. Open `index.html` in a browser, or serve the folder:

```sh
npx http-server .
```

or

```sh
python -m http.server
```

## Project structure

```
spectra-rf-watch/
├── index.html            Page markup
├── assets/
│   ├── css/styles.css    Layout, theme tokens and panel styles
│   └── js/app.js         Simulation and canvas rendering
├── dist/
│   └── spectra-console.html   Single-file version with CSS and JS inlined
└── README.md
```

`dist/spectra-console.html` is a self-contained copy for hosts that take one file. It has no `<html>`/`<head>` wrapper because the host adds one. Edit the files under `assets/` and `index.html`; the single file is a snapshot.

## Controls

- **Pause / Resume** freezes the whole feed.
- **2.4 GHz / 5 GHz** switches the spectrum band.
- **All / Wi-Fi / BLE / Flagged** filters the contacts table.
- Click any radar dot or table row to open its detail panel.

Fonts are IBM Plex Sans and IBM Plex Mono from Google Fonts. Nothing else is loaded from outside the folder. The page respects `prefers-reduced-motion`.
