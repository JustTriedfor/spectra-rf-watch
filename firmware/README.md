# Firmware

## heltec_v4_sweep_gnss

For the Heltec WiFi LoRa 32 V4. It prints two things over USB, which the Spectra dashboard turns into panels:

- **Sub-GHz sweep:** received signal strength across 903–928 MHz, sent as 5 MHz segments of 25 × 0.2 MHz bins:
  ```
  S,<millis>,<start MHz>,<step MHz>,<n>,<rssi_1>,...,<rssi_n>
  ```
  The frequency field is the segment **start**, so leave the sweep panel on **Freq = start**.
- **GNSS:** NMEA sentences from the L76K module on the V4 expansion kit's GNSS connector (the bare board has no GNSS), forwarded line by line. The firmware tries 9600, 115200 and 38400 baud until it sees valid sentences; the L76K talks at 9600. If nothing arrives for 30 s it prints a hint line.

  If the module reports `$GPTXT,...,ANTENNA OPEN`, it doesn't see a GNSS antenna on its own connector. It still sends sentences, but it won't get a fix until an active GNSS antenna is attached and can see the sky.

It also prints a hello line every 30 s, so the dashboard names the board and picks the Heltec V4 preset. The hello line includes `fem`, the RF front end the firmware detected (see below).

The board's screen shows the same data without a computer:

- **Top:** the strongest signal in the band, e.g. `PK 925.9 MHz -60 dBm`
- **Middle:** the live spectrum, one column per 0.2 MHz bin from -120 to -40 dBm, with a marker over the peak
- **Bottom:** the band edges, then the GNSS status: `searching...`, `antenna open`, `no data`, or latitude, longitude and satellites once there's a fix

The radio only listens. Nothing is transmitted.

### Build and flash

Arduino IDE:
- **Board:** Heltec WiFi LoRa 32(V4)
- **USB CDC On Boot:** Enabled
- **Libraries:** RadioLib 8.x, Adafruit SSD1306 (installs Adafruit GFX and BusIO with it)

Or with arduino-cli (use `--port` for your board's COM port):

```powershell
arduino-cli lib install RadioLib "Adafruit SSD1306"
arduino-cli compile -b "esp32:esp32:heltec_wifi_lora_32_V4:CDCOnBoot=cdc" firmware/heltec_v4_sweep_gnss
arduino-cli upload -b "esp32:esp32:heltec_wifi_lora_32_V4:CDCOnBoot=cdc" -p COM12 firmware/heltec_v4_sweep_gnss
```

Press **Release port** in the dashboard before uploading, and **Attach** afterwards.

### Pins

LoRa and power pins come from the ESP32 Arduino core's `heltec_wifi_lora_32_V4` variant. The GNSS and RF front-end pins come from Meshtastic's `variants/esp32s3/heltec_v4/variant.h`.

| Function | GPIO |
| --- | --- |
| SX1262 CS / SCK / MOSI / MISO | 8 / 9 / 10 / 11 |
| SX1262 RESET / BUSY / DIO1 | 12 / 13 / 14 |
| TCXO | 1.8 V on DIO3; DIO2 is the RF switch |
| FEM power (LDO), FEM enable | 7 (HIGH), 2 (HIGH) |
| FEM receive LNA (V4.3, KCT8103L only) | 5 LOW |
| FEM PA mode (V4.2, GC1109 only) | 46 LOW (bypass, we never transmit) |
| GNSS data into the ESP32 / out to the module | 39 / 38 |
| GNSS enable / reset / wake | 34 (LOW = on) / 42 (HIGH) / 40 (HIGH) |
| Vext peripheral power (OLED, antenna boost) | 36 (LOW = on) |
| OLED SDA / SCL / reset | 17 / 18 / 21 (SSD1306 at I2C 0x3C) |

**Front-end detection.** V4.2 boards use a GC1109 front end and V4.3 boards a KCT8103L. Like Meshtastic, the firmware reads GPIO 2 as an input after powering the front end: the KCT8103L pulls it high, the GC1109 doesn't. It then drives only that chip's pins. Driving GPIO 5 on a V4.2 board cuts off the receive path, and every bin reads a flat -124.

Signal levels are not calibrated. They depend on the front end's LNA gain, so compare them with each other rather than treating them as absolute dBm.
