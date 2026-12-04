# Firmware

Two firmwares for the Heltec WiFi LoRa 32 V4. Both show their pages on the board's own screen and send the same data over USB to the Spectra dashboard.

| Firmware | For | Transmits? |
| --- | --- | --- |
| [heltec_v4_lora_lab](heltec_v4_lora_lab) | Spectrum scanning, SWR estimate, LoRa range tests | Only on its BEACON page |
| [heltec_v4_gps_lab](heltec_v4_gps_lab) | GPS: maps, navigation, trip stats, accuracy, sun times | Never: no transmit code at all |

Use **gps-lab** when you have no LoRa antenna, or aren't sure yours is a good match. A LoRa radio that transmits into a missing or badly matched antenna gets the power reflected back into its amplifier, which can damage it. Receiving can't do that. gps-lab never transmits.

## heltec_v4_gps_lab

A receive-only GNSS firmware. It can't transmit on the LoRa radio:
- **No transmit code.** The radio library isn't compiled in, so the firmware has no code that could start a transmission.
- **Radio asleep.** At boot the SX1262 gets exactly one command, *SetSleep* (opcode `0x84`). The firmware then checks the chip's BUSY line, which stays high while it sleeps, and shows the result on the boot screen and the POWER page (`LORA OFF`). The chip-select line is held high afterwards, because a falling edge on it is what wakes the chip.
- **Front end unpowered.** The power supply (GPIO 7) and enable (GPIO 2) of the RF front end, the external PA/LNA chip, are driven low and stay low.
- **Wi-Fi and Bluetooth** are never started.

This is as far as firmware can go. Flashing a different firmware brings the radio back. Only removing the parts would disable it in hardware.

### Pages

Long-press **PRG** (0.7 s) for the next page. A short press does the page's own action.

| Page | Shows | Short press |
| --- | --- | --- |
| **GPS** | Position, altitude, speed, HDOP, satellites used, UTC time and date, compass with course | coordinate format: degrees / deg-min-sec / Maidenhead grid locator |
| **SKY** | Sky plot of the satellites (filled = used in the fix), signal bars for the strongest 9, fix type, PDOP, antenna state | — |
| **TRACK** | Breadcrumb map of where you've been, north up, with start marker, home marker, your position and direction, scale bar, distance from start and home | zoom: fit all / 25 m / 100 m / 500 m / 2 km / 10 km |
| **HOME** | Arrow and distance back to a saved spot, bearing, how much to climb or drop, ETA at your current speed. North up when standing, direction of travel up when moving | save this spot as home (press twice to replace one) |
| **TRIP** | Speed, distance, max speed, moving average, moving time, climb and descent, altitude graph of the last 12.5 minutes | press twice: reset the trip and the track |
| **ACCURACY** | Scatter plot of where each fix lands while the board stands still, with the 50 % and 95 % circles (CEP), 2DRMS, vertical spread and time to first fix | start over |
| **SUN** | The sun's height over the local day with the sun's position now, sunrise, sunset, solar noon, day length, elevation and azimuth | — |
| **POWER** | Battery voltage, charge %, trend, rough time left, uptime, voltage graph, radio status | — |

The board starts on the page it was last on. Home is kept across restarts. Trip and track start fresh at every boot.

**How the numbers are filtered.** Fixes with HDOP above 5 are left out of the track, trip and accuracy pages. Distance is added in steps of at least 5 m, and only while moving faster than 1.5 km/h, so a board lying on a table doesn't creep up the odometer. Climb and descent count in 3 m steps. The track keeps 400 points: when they're used up, every other point is dropped and the spacing doubles, so long trips still fit.

**Accuracy page.** Put the board down and leave it. CEP 50 % is the radius that holds half the fixes, CEP 95 % the one that holds 95 % of them, and 2DRMS is twice the RMS distance from the average. They tell you how far to trust a single reading at that spot. Moving more than 50 m starts a new set.

**Local time.** The SUN page guesses your time zone from the longitude (15° per hour). That ignores political borders and daylight saving, so set `LOCAL_UTC_OFFSET_MIN` in `config.h` if the clock is off (for example `420` for UTC+7).

### Serial output (USB, 115200)

| Line | Meaning |
| --- | --- |
| `$GN...`, `$GP...`, `$BD...` | NMEA from the GNSS module, forwarded as is |
| `{"type":"trip",...}` | Distance, speed, max, moving average, moving time, climb, descent. Every 5 s after the first fix |
| `{"type":"nav",...}` | Distance, bearing, height difference and ETA to home. Every 5 s while home is set and there's a fix |
| `{"type":"fix_quality",...}` | CEP 50 %, CEP 95 %, 2DRMS, vertical spread, fixes used, HDOP, time to first fix. Every 5 s |
| `{"type":"power",...}` | Battery, every 5 s |
| `E,ms,text` | Info and errors |
| `{"spectra":1,...}` | Hello every 30 s. It includes `"tx":false` and lists the sweep and LoRa panels as off, so the dashboard doesn't ask for them |

Build and flash it the same way as lora-lab below, with `firmware/heltec_v4_gps_lab` as the sketch. It only needs the U8g2 library. Settings are in its own `config.h`.

## heltec_v4_lora_lab

lora-lab for the Heltec WiFi LoRa 32 V4: a spectrum scanner, GNSS display, battery monitor, antenna SWR estimator and LoRa range tester in one firmware. Everything shows on the board's own screen. The same data also goes over USB to the Spectra dashboard, which turns it into panels.

### Pages

Long-press **PRG** (0.7 s) for the next page. A short press does the page's own action.

| Page | Shows | Short press |
| --- | --- | --- |
| **SCAN** | Spectrum and waterfall of one 5 MHz range, peak, floor, busy %, and a map of all five ranges | next range |
| **GPS** | Latitude, longitude, altitude, speed, HDOP, satellites used, UTC time and date, compass with course | — |
| **SKY** | Sky plot of the satellites (filled = used in the fix), signal bars for the strongest 9, fix type, PDOP, antenna state | — |
| **POWER** | Battery voltage, charge %, trend in mV per minute, rough time left, uptime, and a ~6 minute voltage graph | — |
| **SWR** | Estimated antenna SWR, return loss and mismatch loss, with a graph of the reference signal against the baseline | save baseline |
| **LISTEN** | Range-test receiver: RSSI, signal meter, RSSI graph with lost-packet ticks, SNR, sender, loss % | next speed profile |
| **BEACON** | Range-test transmitter with countdown or rate, airtime and duty cycle | next speed profile |

The board starts on the page it was last on, except BEACON. BEACON is the last page and the only one that transmits. It waits 1.5 s before its first packet, so you can long-press past it. Fit an antenna before using it.

GPS, SKY, POWER and SWR keep sweeping the band in the background, so the dashboard's sweep panel stays live. LISTEN and BEACON need the radio for the link, so the sweep pauses there.

### SWR estimate

The board can't measure reflected power, because it has no directional coupler. What it can do is receive. An antenna mismatch loses the same share of power when receiving as when transmitting, so the SWR page watches a steady signal (by default the GSM-900 downlink carriers above 925 MHz) and compares it with a baseline:

1. Fit your best antenna and open the SWR page.
2. When `REF` shows a level, short-press PRG to save it as the baseline. The baseline is kept across restarts.
3. Swap antennas, cables or adapters. The page treats any drop below the baseline as mismatch loss *L* and shows:
   - |Γ| = √(1 − 10^(−L/10))
   - SWR = (1 + |Γ|) / (1 − |Γ|)
   - return loss = −20·log₁₀|Γ|

Read it as an estimate. Cable loss, antenna orientation, your body and fading also lower the reference, and they all count as mismatch here. `SD` shows how much the reference is moving. Above 2.5 dB the page says `UNSTABLE`. Keep the board still and compare antennas in the same spot. If the reference band has nothing steady in it, the page says `NO REF`. In that case set `SWR_REF_RANGE` in `config.h` to a range with a constant carrier.

### Battery

The voltage comes from the V4's divider on GPIO 1, switched on by GPIO 37, with the factor Meshtastic uses. Charge % follows a typical LiPo curve. The status (`CHARGING`, `ON BATT`, `FULL/USB`, `USB ONLY`) is a guess from the voltage and its trend, because the board has no charger status pin. It takes two minutes to settle after boot.

### Serial output (USB, 115200)

| Line | Meaning |
| --- | --- |
| `S,ms,start,step,n,rssi...` | One 5 MHz range sweep. The frequency field is the range **start**, so leave the dashboard's sweep panel on **Freq = start** |
| `$GN...`, `$GP...`, `$BD...` | NMEA from the GNSS module, forwarded as is |
| `{"type":"power",...}` | Battery, every 5 s |
| `{"type":"swr",...}` | SWR estimate, every second while the SWR page is open |
| `P,...` and `{"type":"lora_rx",...}` | A range-test packet received on LISTEN |
| `T,ms,seq` | A packet sent on BEACON |
| `E,ms,text` | Info and errors |
| `{"spectra":1,...}` | Hello every 30 s, so the dashboard names the board |

### Build and flash

Arduino IDE:
- **Board:** Heltec WiFi LoRa 32(V4)
- **USB CDC On Boot:** Enabled
- **Libraries:** RadioLib 8.x, U8g2

Or with arduino-cli (use `-p` for your board's COM port):

```powershell
arduino-cli lib install RadioLib U8g2
arduino-cli compile -b "esp32:esp32:heltec_wifi_lora_32_V4:CDCOnBoot=cdc" firmware/heltec_v4_lora_lab
arduino-cli upload -b "esp32:esp32:heltec_wifi_lora_32_V4:CDCOnBoot=cdc" -p COM12 firmware/heltec_v4_lora_lab
```

Press **Release port** in the dashboard before uploading, and **Attach** afterwards. If the board doesn't respond, hold PRG, tap RST and release PRG to enter the bootloader. After flashing, tap RST so it boots normally.

Settings (link frequency, power, speed profiles, scan range, SWR reference) live in `config.h`. The link defaults to 921.0 MHz at 5 dBm with the external PA off. Check your local rules before transmitting.

### Pins

LoRa and power pins come from the ESP32 Arduino core's `heltec_wifi_lora_32_V4` variant. The GNSS, battery and RF front-end pins come from Meshtastic's `variants/esp32s3/heltec_v4/variant.h`.

| Function | GPIO |
| --- | --- |
| SX1262 CS / SCK / MOSI / MISO | 8 / 9 / 10 / 11 |
| SX1262 RESET / BUSY / DIO1 | 12 / 13 / 14 |
| TCXO | 1.8 V on DIO3; DIO2 is the RF switch |
| FEM power (LDO), FEM enable | 7 (HIGH), 2 (HIGH) |
| FEM receive LNA (V4.3, KCT8103L only) | 5 LOW (HIGH while transmitting) |
| FEM PA (V4.2, GC1109 only) | 46: LOW = bypass, HIGH = PA while transmitting if `FEM_USE_PA` |
| GNSS data into the ESP32 / out to the module | 39 / 38 |
| GNSS enable / reset / wake | 34 (LOW = on) / 42 (HIGH) / 40 (HIGH) |
| Vext peripheral power (OLED, antenna boost) | 36 (LOW = on) |
| OLED SDA / SCL / reset | 17 / 18 / 21 (SSD1306) |
| Battery divider / divider enable | 1 / 37 (HIGH = on) |
| PRG button / LED | 0 / 35 |

**Front-end detection.** V4.2 boards use a GC1109 front end and V4.3 boards a KCT8103L. Like Meshtastic, the firmware reads GPIO 2 as an input after powering the front end: the KCT8103L pulls it high, the GC1109 doesn't. It then drives only that chip's pins. Driving GPIO 5 on a V4.2 board cuts off the receive path.

**RSSI settling.** Every time the SX1262 starts receiving, its RSSI average restarts and climbs from −127.5 dBm to the real level over about 6 ms at 125 kHz. Each scan bin waits `SCAN_SETTLE_US` (6.5 ms) before reading. The TCXO is kept running between bins (`setStandbyXOSC`), otherwise each receive start would add another ~6 ms.

Signal levels are not calibrated. They depend on the front end's LNA gain, so compare them with each other rather than treating them as absolute dBm.

### History

lora-lab started as a PlatformIO project with SCAN, LISTEN and BEACON. Version 2.0 moves it to the Arduino IDE / arduino-cli and RadioLib 8, and adds:
- the GPS, SKY, POWER and SWR pages
- GNSS forwarding for the web dashboard
- front-end auto-detection
- settled RSSI readings
- the web dashboard JSON lines
