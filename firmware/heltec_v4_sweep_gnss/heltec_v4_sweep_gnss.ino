/*
  Spectra sweep + GNSS firmware for the Heltec WiFi LoRa 32 V4

  Prints, over the USB serial port:
    - RSSI sweep lines across 903-928 MHz, in the format the dashboard reads:
        S,<millis>,<start MHz>,<step MHz>,<n>,<rssi_1>,...,<rssi_n>
      Each line is one 5 MHz segment of 25 bins x 0.2 MHz. The frequency
      field is the segment START, so set the sweep panel to "Freq = start".
    - NMEA sentences from the L76K GNSS module on the GNSS connector,
      forwarded line by line.
    - A hello line every 30 s so the dashboard names the board.

  The board's OLED shows the live spectrum, the strongest signal and the
  GNSS status, so it's useful without a computer too.

  The radio only listens. Nothing is ever transmitted.

  Build (Arduino IDE or arduino-cli):
    Board: Heltec WiFi LoRa 32(V4)   (esp32:esp32:heltec_wifi_lora_32_V4)
    USB CDC On Boot: Enabled         (so Serial is the USB port)
    Libraries: RadioLib 8.x, Adafruit SSD1306 (pulls in Adafruit GFX)

  Pins: LoRa and power from the ESP32 core's heltec_wifi_lora_32_V4 variant;
  GNSS and RF front end from Meshtastic's variants/esp32s3/heltec_v4/variant.h.
*/
#include <RadioLib.h>
#include <SPI.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>

// ---- SX1262 -------------------------------------------------------------
static const int LORA_CS = 8, LORA_SCK = 9, LORA_MOSI = 10, LORA_MISO = 11;
static const int LORA_RST = 12, LORA_BUSY = 13, LORA_DIO1 = 14;

// ---- RF front end (V4.2: GC1109, V4.3: KCT8103L) -------------------------
static const int FEM_LDO = 7;      // VFEM_Ctrl: LDO for the FEM, HIGH = on
static const int FEM_CSD = 2;      // chip enable, HIGH = on
static const int FEM_CTX_V43 = 5;  // KCT8103L: LOW = receive through the LNA
static const int FEM_CPS_V42 = 46; // GC1109: LOW = PA bypass (we never transmit)

// ---- GNSS connector (L76K) ----------------------------------------------
static const int GNSS_RX = 39;     // data from the module into the ESP32
static const int GNSS_TX = 38;     // data from the ESP32 to the module
static const int GNSS_EN = 34;     // power enable, active LOW
static const int GNSS_RST = 42;    // reset, LOW for >100 ms resets
static const int GNSS_WAKE = 40;   // HIGH = keep awake

static const int VEXT = 36;        // peripheral power (OLED, antenna boost), active LOW

// ---- OLED (SSD1306, 128 x 64, I2C 0x3C) -----------------------------------
static const int OLED_SDA = 17, OLED_SCL = 18, OLED_RST = 21;
static const uint32_t OLED_EVERY_MS = 500;

// ---- sweep plan ---------------------------------------------------------
static const float SWEEP_START_MHZ = 903.0f;
static const float SEG_SPAN_MHZ = 5.0f;
static const int SEGMENTS = 5;          // 903-928 MHz
static const int BINS = 25;
static const float STEP_MHZ = 0.2f;
static const uint32_t MIN_SEG_MS = 50;  // at most ~20 sweep lines a second

SX1262 radio = new Module(LORA_CS, LORA_DIO1, LORA_RST, LORA_BUSY);
static const char* femType = "unknown";
HardwareSerial GNSS(1);
Adafruit_SSD1306 oled(128, 64, &Wire, OLED_RST);
static bool oledOk = false;
static uint32_t lastDraw = 0;

// Latest reading per bin, for the screen. -128 = not measured yet.
static int8_t spec[SEGMENTS * BINS];

// What the screen shows about GNSS, parsed from the sentences we forward.
static int gnssFix = 0, gnssSats = 0;
static float gnssLat = 0, gnssLon = 0;
static char gnssAntenna = '?';  // 'O' open, 'K' ok, 'S' short, '?' not reported

static const uint32_t GNSS_BAUDS[] = {9600, 115200, 38400};
static int gnssBaudIdx = 0;
static char gnssLine[160];
static size_t gnssLen = 0;
static uint32_t gnssLastValid = 0, gnssBaudSince = 0, lastHello = 0, lastGnssWarn = 0;
static bool radioOk = false;

void hello() {
  Serial.print("{\"spectra\":1,\"name\":\"Heltec V4 sweep + GNSS\",\"board\":\"heltec_v4\",\"fw\":\"spectra-sweep-gnss 1.1\",\"radio\":");
  Serial.print(radioOk ? "\"ok\"" : "\"error\"");
  Serial.print(",\"fem\":\"");
  Serial.print(femType);
  Serial.print("\",\"gnss_baud\":");
  Serial.print(GNSS_BAUDS[gnssBaudIdx]);
  Serial.print(",\"oled\":");
  Serial.print(oledOk ? "true" : "false");
  Serial.print("}\n");
}

void gnssBegin() {
  GNSS.end();
  GNSS.setRxBufferSize(2048);
  GNSS.begin(GNSS_BAUDS[gnssBaudIdx], SERIAL_8N1, GNSS_RX, GNSS_TX);
  gnssBaudSince = millis();
  gnssLen = 0;
}

// NMEA "ddmm.mmmm" + hemisphere -> signed degrees.
static float nmeaDeg(const char* v, const char* hemi) {
  if (!*v) return 0;
  float x = atof(v);
  int d = (int)(x / 100);
  float deg = d + (x - d * 100) / 60.0f;
  return (*hemi == 'S' || *hemi == 'W') ? -deg : deg;
}

// Pick out what the screen needs: fix, satellites, position, antenna state.
static void parseNmea(char* l) {
  if (strstr(l, "TXT,") && strstr(l, "ANTENNA")) {
    if (strstr(l, "OPEN")) gnssAntenna = 'O';
    else if (strstr(l, "SHORT")) gnssAntenna = 'S';
    else if (strstr(l, "OK")) gnssAntenna = 'K';
    return;
  }
  if (strlen(l) < 7 || strncmp(l + 3, "GGA,", 4) != 0) return;
  // Split on commas, keeping empty fields.
  char buf[160];
  strncpy(buf, l, sizeof(buf) - 1);
  buf[sizeof(buf) - 1] = 0;
  char* f[16];
  int n = 0;
  f[n++] = buf;
  for (char* c = buf; *c && n < 16; c++) {
    if (*c == ',' || *c == '*') { *c = 0; f[n++] = c + 1; }
  }
  if (n < 8) return;
  gnssFix = atoi(f[6]);
  gnssSats = atoi(f[7]);
  if (gnssFix > 0) {
    gnssLat = nmeaDeg(f[2], f[3]);
    gnssLon = nmeaDeg(f[4], f[5]);
  }
}

// Forward complete NMEA lines; called between sweep bins so nothing is lost.
void pumpGnss() {
  while (GNSS.available()) {
    char c = (char)GNSS.read();
    if (c == '\r') continue;
    if (c == '\n') {
      if (gnssLen > 6 && gnssLine[0] == '$') {
        gnssLine[gnssLen] = 0;
        parseNmea(gnssLine);
        gnssLine[gnssLen] = '\n';
        Serial.write((const uint8_t*)gnssLine, gnssLen + 1);
        gnssLastValid = millis();
      }
      gnssLen = 0;
    } else if (gnssLen < sizeof(gnssLine) - 2) {
      if (c == '$') gnssLen = 0;  // resync on a new sentence
      gnssLine[gnssLen++] = c;
    } else {
      gnssLen = 0;  // garbage or wrong baud: drop it
    }
  }
  // No valid sentence for 6 s at this speed: try the next baud rate.
  uint32_t now = millis();
  if (now - gnssLastValid > 6000 && now - gnssBaudSince > 6000) {
    gnssBaudIdx = (gnssBaudIdx + 1) % (int)(sizeof(GNSS_BAUDS) / sizeof(GNSS_BAUDS[0]));
    gnssBegin();
  }
  if (now - gnssLastValid > 30000 && now - lastGnssWarn > 30000) {
    lastGnssWarn = now;
    Serial.print("gnss: no NMEA on the GNSS connector yet; check the module is plugged in\n");
  }
}

// The SX1262 restarts its RSSI averaging each time it enters receive mode: at
// 125 kHz bandwidth the reading climbs from -127.5 to the real level over about
// 6 ms. So each bin waits RSSI_SETTLE_US (forwarding GNSS meanwhile), then
// averages a few reads.
static const uint32_t RSSI_SETTLE_US = 6500;

float binRssi(float mhz) {
  radio.standby(RADIOLIB_SX126X_STANDBY_XOSC);
  radio.setFrequency(RADIOLIB_UNIT_MEGA_FLT(mhz), true);  // image already calibrated for 902-928 MHz
  radio.startReceive();
  uint32_t t0 = micros();
  while (micros() - t0 < RSSI_SETTLE_US) pumpGnss();
  float sum = 0;
  for (int i = 0; i < 3; i++) {
    sum += radio.getRSSI(false);  // instantaneous channel RSSI
    delayMicroseconds(400);
  }
  return sum / 3.0f;
}




// ---- screen -------------------------------------------------------------
// Top: strongest signal. Middle: one column per 0.2 MHz bin, -120 to -40 dBm.
// Bottom: band edges and GNSS status.
static const int SPEC_TOP = 10, SPEC_H = 36, DBM_LO = -120, DBM_HI = -40;

void drawScreen() {
  if (!oledOk) return;
  oled.clearDisplay();
  oled.setTextSize(1);
  oled.setTextColor(SSD1306_WHITE);
  char t[24];

  if (!radioOk) {
    oled.setCursor(0, 0);  oled.print("SPECTRA sweep+GNSS");
    oled.setCursor(0, 24); oled.print("Radio error:");
    oled.setCursor(0, 34); oled.print("SX1262 didn't start");
  } else {
    int pk = -1;
    for (int i = 0; i < SEGMENTS * BINS; i++)
      if (spec[i] > -128 && (pk < 0 || spec[i] > spec[pk])) pk = i;
    oled.setCursor(0, 0);
    if (pk >= 0) {
      snprintf(t, sizeof(t), "PK %.1f MHz %d dBm", SWEEP_START_MHZ + pk * STEP_MHZ, spec[pk]);
      oled.print(t);
    } else {
      oled.print("Sweeping...");
    }
    const int base = SPEC_TOP + SPEC_H - 1;
    for (int i = 0; i < SEGMENTS * BINS; i++) {
      if (spec[i] == -128) continue;
      int h = (spec[i] - DBM_LO) * SPEC_H / (DBM_HI - DBM_LO);
      h = constrain(h, 1, SPEC_H);
      oled.drawFastVLine(1 + i, base - h + 1, h, SSD1306_WHITE);
    }
    if (pk >= 0) oled.fillTriangle(1 + pk - 2, SPEC_TOP - 1, 1 + pk + 2, SPEC_TOP - 1, 1 + pk, SPEC_TOP + 1, SSD1306_WHITE);
    oled.setCursor(0, 47);   oled.print("903");
    oled.setCursor(52, 47);  oled.print("915");
    oled.setCursor(110, 47); oled.print("928");
  }

  oled.setCursor(0, 56);
  if (millis() - gnssLastValid > 10000) {
    oled.print("GPS: no data");
  } else if (gnssFix > 0) {
    snprintf(t, sizeof(t), "%.4f %.4f %d", gnssLat, gnssLon, gnssSats);
    oled.print(t);
  } else if (gnssAntenna == 'O') {
    oled.print("GPS: antenna open");
  } else if (gnssAntenna == 'S') {
    oled.print("GPS: antenna short");
  } else {
    oled.print("GPS: searching...");
  }
  oled.display();
  lastDraw = millis();
}

void setup() {
  Serial.begin(115200);
#if ARDUINO_USB_CDC_ON_BOOT
  Serial.setTxTimeoutMs(0);  // don't stall the sweep when no one is listening
#endif

  pinMode(VEXT, OUTPUT);       digitalWrite(VEXT, LOW);
  pinMode(FEM_LDO, OUTPUT);    digitalWrite(FEM_LDO, HIGH);
  delay(5);
  // Same detection as Meshtastic: V4.3's KCT8103L pulls CSD high, V4.2's GC1109 doesn't.
  pinMode(FEM_CSD, INPUT);
  bool kct = digitalRead(FEM_CSD) == HIGH;
  pinMode(FEM_CSD, OUTPUT);    digitalWrite(FEM_CSD, HIGH);
  if (kct) {
    femType = "KCT8103L";
    pinMode(FEM_CTX_V43, OUTPUT); digitalWrite(FEM_CTX_V43, LOW);  // receive through the LNA
  } else {
    femType = "GC1109";
    pinMode(FEM_CPS_V42, OUTPUT); digitalWrite(FEM_CPS_V42, LOW);  // PA bypass
  }

  pinMode(GNSS_EN, OUTPUT);    digitalWrite(GNSS_EN, LOW);
  pinMode(GNSS_RST, OUTPUT);   digitalWrite(GNSS_RST, HIGH);
  pinMode(GNSS_WAKE, OUTPUT);  digitalWrite(GNSS_WAKE, HIGH);
  delay(1000);  // let the expansion-kit power (and the OLED on Vext) settle, as Meshtastic does

  memset(spec, -128, sizeof(spec));
  Wire.begin(OLED_SDA, OLED_SCL);
  oledOk = oled.begin(SSD1306_SWITCHCAPVCC, 0x3C, true, false);  // pulses OLED_RST; Wire already started on the OLED pins
  if (oledOk) {
    oled.clearDisplay();
    oled.setTextSize(2);
    oled.setTextColor(SSD1306_WHITE);
    oled.setCursor(0, 8);  oled.print("SPECTRA");
    oled.setTextSize(1);
    oled.setCursor(0, 32); oled.print("sweep + GNSS");
    oled.setCursor(0, 44); oled.print("starting...");
    oled.display();
  } else {
    Serial.print("oled: no SSD1306 at 0x3C on pins 17/18\n");
  }
  gnssBegin();
  gnssLastValid = millis();

  SPI.begin(LORA_SCK, LORA_MISO, LORA_MOSI, LORA_CS);
  radio.tcxoVoltage = RadioLibTCXOVoltage_t::Voltage1V8;
  ConfigLoRa_t cfg;
  cfg.frequency = RADIOLIB_UNIT_MEGA_FLT(SWEEP_START_MHZ);
  cfg.bandwidth = RADIOLIB_UNIT_KILO(125);
  int state = radio.begin(cfg);
  if (state == RADIOLIB_ERR_NONE) {
    radio.setDio2AsRfSwitch(true);
    radio.setStandbyXOSC(true);  // keep the TCXO running between bins (as Meshtastic does); otherwise every receive start waits ~6 ms for it
    radio.setRxBoostedGainMode(true);
    radio.setFrequency(RADIOLIB_UNIT_MEGA_FLT(915.0f));  // image calibration for the whole 902-928 MHz band
    radioOk = true;
  } else {
    Serial.printf("radio: SX1262 init failed, code %d\n", state);
  }
  hello();
  lastHello = millis();
}

void loop() {
  if (millis() - lastHello > 30000) {
    hello();
    lastHello = millis();
  }
  if (!radioOk) {
    pumpGnss();
    if (millis() - lastDraw > 1000) drawScreen();
    delay(5);
    return;
  }
  char line[320];
  for (int s = 0; s < SEGMENTS; s++) {
    uint32_t t0 = millis();
    float start = SWEEP_START_MHZ + s * SEG_SPAN_MHZ;
    int n = snprintf(line, sizeof(line), "S,%lu,%.1f,%.2f,%d", (unsigned long)t0, start, STEP_MHZ, BINS);
    for (int i = 0; i < BINS; i++) {
      float r = binRssi(start + i * STEP_MHZ);
      int v = (int)lroundf(r);
      n += snprintf(line + n, sizeof(line) - n, ",%d", v);
      spec[s * BINS + i] = (int8_t)constrain(v, -127, 0);
      pumpGnss();
    }
    line[n++] = '\n';
    Serial.write((const uint8_t*)line, n);
    if (millis() - lastDraw >= OLED_EVERY_MS) drawScreen();
    while (millis() - t0 < MIN_SEG_MS) {
      pumpGnss();
      delay(1);
    }
  }
}
