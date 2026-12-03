"""Hardware presets: USB serial bridges and known boards.

A USB ID tells us the serial chip, not the board on top of it (an Espressif
native-USB port can be a Heltec V4, a T-Beam Supreme, a XIAO...). So each port
gets a list of candidate boards, narrowed by what the firmware sends, and the
dashboard lets the user pick the right one. Add a board by appending to BOARDS.

Sensor types used here match the panel presets in assets/js/hw.js:
  rf_sweep  lora_rx  gps  imu  env  air  power  mesh  generic
"""

# (vid, pid) -> bridge info. pid None matches any product from that vendor.
USB = {
    (0x303A, 0x1001): {"bridge": "Espressif USB Serial/JTAG", "family": "ESP32-S3 / C3 / C6 (native USB)", "bauds": [115200]},
    (0x303A, 0x0002): {"bridge": "Espressif USB CDC", "family": "ESP32-S2 (native USB)", "bauds": [115200]},
    (0x303A, None): {"bridge": "Espressif USB", "family": "ESP32 family", "bauds": [115200]},
    (0x10C4, 0xEA60): {"bridge": "Silicon Labs CP210x", "family": "USB-UART bridge", "bauds": [115200, 9600, 921600]},
    (0x10C4, 0xEA70): {"bridge": "Silicon Labs CP2105", "family": "Dual USB-UART bridge", "bauds": [115200, 9600]},
    (0x1A86, 0x7523): {"bridge": "WCH CH340", "family": "USB-UART bridge", "bauds": [115200, 9600, 57600]},
    (0x1A86, 0x7522): {"bridge": "WCH CH340K", "family": "USB-UART bridge", "bauds": [115200, 9600]},
    (0x1A86, 0x55D4): {"bridge": "WCH CH9102", "family": "USB-UART bridge", "bauds": [115200, 9600]},
    (0x1A86, 0x55D3): {"bridge": "WCH CH343", "family": "USB-UART bridge", "bauds": [115200, 9600]},
    (0x0403, 0x6001): {"bridge": "FTDI FT232R", "family": "USB-UART bridge", "bauds": [115200, 9600, 57600]},
    (0x0403, 0x6010): {"bridge": "FTDI FT2232", "family": "USB-UART bridge", "bauds": [115200, 9600]},
    (0x0403, 0x6014): {"bridge": "FTDI FT232H", "family": "USB-UART bridge", "bauds": [115200, 9600]},
    (0x0403, 0x6015): {"bridge": "FTDI FT231X", "family": "USB-UART bridge", "bauds": [115200, 9600]},
    (0x067B, 0x2303): {"bridge": "Prolific PL2303", "family": "USB-UART bridge (common in GPS pucks)", "bauds": [4800, 9600, 115200]},
    (0x067B, 0x23A3): {"bridge": "Prolific PL2303GS", "family": "USB-UART bridge", "bauds": [4800, 9600, 115200]},
    (0x1546, 0x01A6): {"bridge": "u-blox 6 GNSS", "family": "GNSS receiver", "bauds": [9600, 38400, 115200]},
    (0x1546, 0x01A7): {"bridge": "u-blox 7 GNSS", "family": "GNSS receiver", "bauds": [9600, 38400, 115200]},
    (0x1546, 0x01A8): {"bridge": "u-blox M8 GNSS", "family": "GNSS receiver", "bauds": [9600, 38400, 115200]},
    (0x1546, 0x01A9): {"bridge": "u-blox F9/M9 GNSS", "family": "GNSS receiver", "bauds": [38400, 9600, 115200]},
    (0x2341, None): {"bridge": "Arduino", "family": "Arduino board", "bauds": [115200, 9600]},
    (0x2A03, None): {"bridge": "Arduino.org", "family": "Arduino board", "bauds": [115200, 9600]},
    (0x239A, None): {"bridge": "Adafruit", "family": "nRF52 / RP2040 / SAMD board", "bauds": [115200]},
    (0x2E8A, None): {"bridge": "Raspberry Pi", "family": "RP2040 / RP2350", "bauds": [115200]},
    (0x2886, None): {"bridge": "Seeed Studio", "family": "XIAO / Wio board", "bauds": [115200]},
    (0x16C0, 0x0483): {"bridge": "Teensy", "family": "Teensy (USB serial)", "bauds": [115200]},
    (0x0483, 0x5740): {"bridge": "STM32 Virtual COM", "family": "STM32 (native USB)", "bauds": [115200]},
    (0x0D28, 0x0204): {"bridge": "Arm DAPLink", "family": "micro:bit / mbed", "bauds": [115200]},
    (0x1366, None): {"bridge": "SEGGER J-Link CDC", "family": "Debug probe UART", "bauds": [115200]},
    (0x1915, None): {"bridge": "Nordic Semiconductor", "family": "nRF52 / nRF53", "bauds": [115200]},
    (0x04D8, 0x000A): {"bridge": "Microchip CDC", "family": "PIC / SAM", "bauds": [115200, 9600]},
    (0x1209, None): {"bridge": "pid.codes", "family": "Open hardware", "bauds": [115200]},
}

ESP_NATIVE = [(0x303A, 0x1001)]
CP210X = [(0x10C4, 0xEA60)]
CH9102 = [(0x1A86, 0x55D4), (0x1A86, 0x7523)]

# Board presets. "sensors" are what the hardware can provide; the dashboard
# shows a placeholder for each one the firmware is not sending yet.
BOARDS = [
    # --- LoRa boards -------------------------------------------------------
    {"id": "heltec_v4", "name": "Heltec WiFi LoRa 32 V4", "maker": "Heltec", "mcu": "ESP32-S3R2",
     "radio": "SX1262 + PA (up to 28 dBm)", "band": "863-928 MHz", "gnss": "Optional L76K via GNSS connector",
     "extras": "0.96 in OLED, battery charger", "usb": ESP_NATIVE, "sensors": ["rf_sweep", "lora_rx", "gps", "power"]},
    {"id": "heltec_v3", "name": "Heltec WiFi LoRa 32 V3", "maker": "Heltec", "mcu": "ESP32-S3FN8",
     "radio": "SX1262", "band": "863-928 MHz", "gnss": None, "extras": "0.96 in OLED, battery charger",
     "usb": CP210X, "sensors": ["rf_sweep", "lora_rx", "power"]},
    {"id": "heltec_v2", "name": "Heltec WiFi LoRa 32 V2", "maker": "Heltec", "mcu": "ESP32-D0WDQ6",
     "radio": "SX1276", "band": "863-928 MHz", "gnss": None, "extras": "0.96 in OLED",
     "usb": CP210X, "sensors": ["lora_rx", "power"]},
    {"id": "heltec_tracker", "name": "Heltec Wireless Tracker", "maker": "Heltec", "mcu": "ESP32-S3",
     "radio": "SX1262", "band": "863-928 MHz", "gnss": "UC6580 (GPS, GLONASS, BeiDou, Galileo)",
     "extras": "0.96 in TFT", "usb": ESP_NATIVE, "sensors": ["rf_sweep", "lora_rx", "gps", "power"]},
    {"id": "heltec_stick_v3", "name": "Heltec Wireless Stick Lite V3", "maker": "Heltec", "mcu": "ESP32-S3",
     "radio": "SX1262", "band": "863-928 MHz", "gnss": None, "extras": "", "usb": CP210X, "sensors": ["lora_rx", "power"]},
    {"id": "heltec_t114", "name": "Heltec Mesh Node T114", "maker": "Heltec", "mcu": "nRF52840",
     "radio": "SX1262", "band": "863-928 MHz", "gnss": "Optional L76K", "extras": "1.14 in TFT",
     "usb": [(0x239A, None)], "sensors": ["lora_rx", "gps", "power", "mesh"]},
    {"id": "lilygo_tbeam", "name": "LilyGO T-Beam", "maker": "LilyGO", "mcu": "ESP32",
     "radio": "SX1276 or SX1262", "band": "433 / 868 / 915 MHz", "gnss": "u-blox NEO-6M / NEO-M8N",
     "extras": "AXP192/AXP2101 power chip, 18650 holder", "usb": CH9102 + CP210X, "sensors": ["lora_rx", "gps", "power"]},
    {"id": "lilygo_tbeam_supreme", "name": "LilyGO T-Beam Supreme", "maker": "LilyGO", "mcu": "ESP32-S3",
     "radio": "SX1262", "band": "868 / 915 MHz", "gnss": "Quectel L76K or u-blox MAX-M10S",
     "extras": "QMI8658 IMU, QMC6310 compass, BME280, AXP2101", "usb": ESP_NATIVE,
     "sensors": ["lora_rx", "gps", "imu", "env", "power"]},
    {"id": "lilygo_t3s3", "name": "LilyGO T3-S3", "maker": "LilyGO", "mcu": "ESP32-S3",
     "radio": "SX1262 / SX1276 / SX1280 / LR1121", "band": "433 / 868 / 915 MHz / 2.4 GHz", "gnss": None,
     "extras": "0.96 in OLED, SD slot", "usb": ESP_NATIVE, "sensors": ["rf_sweep", "lora_rx", "power"]},
    {"id": "lilygo_tdeck", "name": "LilyGO T-Deck", "maker": "LilyGO", "mcu": "ESP32-S3",
     "radio": "SX1262", "band": "868 / 915 MHz", "gnss": "Optional (T-Deck Plus has L76K)",
     "extras": "Keyboard, 2.8 in display, trackball", "usb": ESP_NATIVE, "sensors": ["lora_rx", "gps", "power"]},
    {"id": "lilygo_techo", "name": "LilyGO T-Echo", "maker": "LilyGO", "mcu": "nRF52840",
     "radio": "SX1262", "band": "433 / 868 / 915 MHz", "gnss": "Quectel L76K",
     "extras": "E-paper, BME280 (some versions)", "usb": [(0x239A, None)], "sensors": ["lora_rx", "gps", "env", "power", "mesh"]},
    {"id": "lilygo_tlora_v21", "name": "LilyGO LoRa32 V2.1", "maker": "LilyGO", "mcu": "ESP32",
     "radio": "SX1276", "band": "433 / 868 / 915 MHz", "gnss": None, "extras": "0.96 in OLED, SD slot",
     "usb": CH9102 + CP210X, "sensors": ["lora_rx", "power"]},
    {"id": "rak4631", "name": "RAKwireless WisBlock RAK4631", "maker": "RAKwireless", "mcu": "nRF52840",
     "radio": "SX1262", "band": "863-928 MHz", "gnss": "Optional RAK12500 (u-blox ZOE-M8Q)",
     "extras": "Optional RAK1906 environment, RAK1904 accelerometer", "usb": [(0x239A, 0x8029), (0x239A, None)],
     "sensors": ["lora_rx", "gps", "env", "imu", "power", "mesh"]},
    {"id": "seeed_t1000e", "name": "Seeed SenseCAP T1000-E", "maker": "Seeed Studio", "mcu": "nRF52840",
     "radio": "LR1110", "band": "863-928 MHz", "gnss": "Airoha AG3335", "extras": "Accelerometer, temperature, light",
     "usb": [(0x2886, None)], "sensors": ["lora_rx", "gps", "imu", "env", "power", "mesh"]},
    {"id": "seeed_wio_e5", "name": "Seeed Wio-E5 Dev Kit", "maker": "Seeed Studio", "mcu": "STM32WLE5",
     "radio": "STM32WL (SX126x core)", "band": "868 / 915 MHz", "gnss": None, "extras": "AT command firmware",
     "usb": CH9102, "sensors": ["lora_rx"]},
    {"id": "adafruit_feather_rp2040_rfm", "name": "Adafruit Feather RP2040 RFM95", "maker": "Adafruit", "mcu": "RP2040",
     "radio": "RFM95W (SX1276)", "band": "868 / 915 MHz", "gnss": None, "extras": "",
     "usb": [(0x239A, None)], "sensors": ["lora_rx", "power"]},
    {"id": "rylr998", "name": "Reyax RYLR998 (via USB-UART)", "maker": "Reyax", "mcu": None,
     "radio": "SX1262 (AT firmware)", "band": "868 / 915 MHz", "gnss": None, "extras": "+RCV lines",
     "usb": CP210X + CH9102 + [(0x0403, 0x6001)], "sensors": ["lora_rx"]},
    # --- GNSS --------------------------------------------------------------
    {"id": "ublox_usb", "name": "u-blox USB GNSS receiver", "maker": "u-blox", "mcu": None, "radio": None, "band": None,
     "gnss": "u-blox 6 / 7 / M8 / M9 / F9", "extras": "NMEA over USB",
     "usb": [(0x1546, 0x01A6), (0x1546, 0x01A7), (0x1546, 0x01A8), (0x1546, 0x01A9)], "sensors": ["gps"]},
    {"id": "gps_puck", "name": "USB GPS puck (NMEA)", "maker": "Generic", "mcu": None, "radio": None, "band": None,
     "gnss": "SiRF / MediaTek / u-blox", "extras": "4800 or 9600 baud NMEA",
     "usb": [(0x067B, 0x2303), (0x067B, 0x23A3)] + CP210X + CH9102, "sensors": ["gps"]},
    # --- Motion / environment ---------------------------------------------
    {"id": "m5stack_core2", "name": "M5Stack Core2", "maker": "M5Stack", "mcu": "ESP32",
     "radio": None, "band": None, "gnss": None, "extras": "MPU6886 IMU, AXP192, touch display",
     "usb": CH9102 + CP210X, "sensors": ["imu", "power"]},
    {"id": "m5stack_atoms3", "name": "M5Stack AtomS3", "maker": "M5Stack", "mcu": "ESP32-S3",
     "radio": None, "band": None, "gnss": None, "extras": "MPU6886 IMU, 0.85 in display",
     "usb": ESP_NATIVE, "sensors": ["imu"]},
    {"id": "arduino_nano33_ble_sense", "name": "Arduino Nano 33 BLE Sense", "maker": "Arduino", "mcu": "nRF52840",
     "radio": None, "band": None, "gnss": None, "extras": "LSM9DS1 / BMI270 IMU, HTS221, LPS22HB, APDS9960",
     "usb": [(0x2341, 0x805A), (0x2341, 0x8058)], "sensors": ["imu", "env"]},
    {"id": "arduino_nicla_sense_me", "name": "Arduino Nicla Sense ME", "maker": "Arduino", "mcu": "nRF52832",
     "radio": None, "band": None, "gnss": None, "extras": "BHI260AP IMU, BMM150, BMP390, BME688",
     "usb": [(0x2341, None)], "sensors": ["imu", "env", "air"]},
    {"id": "microbit_v2", "name": "BBC micro:bit V2", "maker": "Micro:bit Foundation", "mcu": "nRF52833",
     "radio": None, "band": None, "gnss": None, "extras": "LSM303AGR accelerometer and compass",
     "usb": [(0x0D28, 0x0204)], "sensors": ["imu", "env"]},
    {"id": "seeed_xiao_esp32s3_sense", "name": "Seeed XIAO ESP32-S3 Sense", "maker": "Seeed Studio", "mcu": "ESP32-S3",
     "radio": None, "band": None, "gnss": None, "extras": "Camera, microphone", "usb": ESP_NATIVE, "sensors": ["generic"]},
    # --- Generic fallbacks --------------------------------------------------
    {"id": "esp32s3_generic", "name": "ESP32-S3 board", "maker": "Generic", "mcu": "ESP32-S3", "radio": None, "band": None,
     "gnss": None, "extras": "", "usb": ESP_NATIVE, "sensors": []},
    {"id": "esp32_generic", "name": "ESP32 board", "maker": "Generic", "mcu": "ESP32", "radio": None, "band": None,
     "gnss": None, "extras": "", "usb": CP210X + CH9102, "sensors": []},
    {"id": "arduino_generic", "name": "Arduino board", "maker": "Arduino", "mcu": None, "radio": None, "band": None,
     "gnss": None, "extras": "", "usb": [(0x2341, None), (0x2A03, None)], "sensors": []},
    {"id": "rp2040_generic", "name": "RP2040 / Pico board", "maker": "Generic", "mcu": "RP2040", "radio": None, "band": None,
     "gnss": None, "extras": "", "usb": [(0x2E8A, None)], "sensors": []},
    {"id": "stm32_generic", "name": "STM32 board", "maker": "Generic", "mcu": "STM32", "radio": None, "band": None,
     "gnss": None, "extras": "", "usb": [(0x0483, 0x5740)], "sensors": []},
    {"id": "serial_generic", "name": "Serial device", "maker": "Generic", "mcu": None, "radio": None, "band": None,
     "gnss": None, "extras": "", "usb": [], "sensors": []},
]
BOARD_BY_ID = {b["id"]: b for b in BOARDS}


def usb_info(vid, pid):
    if vid is None:
        return None
    return USB.get((vid, pid)) or USB.get((vid, None))


def candidates(vid, pid):
    """Boards whose USB IDs match, most specific first, generic fallbacks last."""
    exact, vendor = [], []
    for b in BOARDS:
        for v, p in b["usb"]:
            if v == vid and p == pid:
                exact.append(b["id"])
                break
            if v == vid and p is None:
                vendor.append(b["id"])
                break
    out = []
    for i in exact + vendor:
        if i not in out:
            out.append(i)
    generic = [i for i in out if BOARD_BY_ID[i]["maker"] == "Generic"]
    out = [i for i in out if i not in generic] + generic
    if "serial_generic" not in out:
        out.append("serial_generic")
    return out


def public_presets():
    boards = [{k: v for k, v in b.items() if k != "usb"} for b in BOARDS]
    usb = [{"vid": "%04X" % v, "pid": ("%04X" % p) if p is not None else "*", **info} for (v, p), info in USB.items()]
    return {"boards": boards, "usb": usb}
