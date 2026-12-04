// lora-lab for the Heltec WiFi LoRa 32 V4 (ESP32-S3 + SX1262 + SSD1306 OLED).
// Long-press PRG to go to the next page; short press does the page's own action.
//
//   SCAN   - zoomed spectrum + waterfall of one 5 MHz range, side panel, map of all ranges.
//            Short press = next range.
//   GPS    - position, altitude, speed, course, UTC time and fix quality.
//   SKY    - satellites on a sky plot, signal bars, fix type, DOP and antenna state.
//   POWER  - battery voltage, charge estimate, trend and a voltage graph.
//   SWR    - antenna match estimate from a reference signal. Short press = save baseline.
//   LISTEN - receives range-test packets: big RSSI + meter, scrolling RSSI graph that marks
//            lost packets, link stats. Short press = next speed profile.
//   BEACON - transmits a numbered packet on a timer with a countdown and ripple animation.
//            Short press = next speed profile. The only page that transmits.
//
// GPS, SKY, POWER and SWR keep sweeping the band in the background, so the Spectra web
// dashboard keeps getting data. LISTEN and BEACON need the radio for the link.
//
// Serial (115200, USB) lines:
//   S,ms,startMHz,stepMHz,n,rssi0,rssi1,...      spectrum sweep of one range
//   $GN...                                        NMEA from the GNSS module, forwarded as is
//   P,ms,id,seq,rssi,snr,lost                     received packet (LISTEN)
//   T,ms,seq                                      transmitted packet (BEACON)
//   E,ms,text                                     error / info
//   {"spectra":1,...}                             hello, every 30 s
//   {"type":"power",...} {"type":"swr",...} {"type":"lora_rx",...}   for the web dashboard
//
// Build: board "Heltec WiFi LoRa 32(V4)", USB CDC On Boot enabled,
//        libraries RadioLib 8.x and U8g2.

#include <Arduino.h>
#include <SPI.h>
#include <RadioLib.h>
#include <U8g2lib.h>
#include <Preferences.h>
#include "config.h"
#include "types.h"

// ---- pins (Meshtastic variants/esp32s3/heltec_v4 + the ESP32 core's V4 variant) ----
static const int PIN_LORA_CS = 8, PIN_LORA_SCK = 9, PIN_LORA_MOSI = 10, PIN_LORA_MISO = 11;
static const int PIN_LORA_RST = 12, PIN_LORA_BUSY = 13, PIN_LORA_DIO1 = 14;
static const int PIN_OLED_SDA = 17, PIN_OLED_SCL = 18, PIN_OLED_RST = 21;
static const int PIN_VEXT = 36;        // active LOW: OLED (and antenna boost per Meshtastic)
static const int PIN_LED = 35;
static const int PIN_BUTTON = 0;       // PRG
static const int PIN_BAT = 1;          // battery divider
static const int PIN_BAT_CTRL = 37;    // HIGH = divider on
// RF front end. The SX1262's DIO2 drives the TX/RX switch itself.
static const int PIN_FEM_POWER = 7;    // HIGH = FEM supply on (both variants)
static const int PIN_FEM_CSD = 2;      // HIGH = FEM enabled (both variants)
static const int PIN_FEM_CPS = 46;     // GC1109 (V4.2): HIGH = PA on TX, LOW = bypass
static const int PIN_FEM_CTX = 5;      // KCT8103L (V4.3): LOW = RX through the LNA
// GNSS connector (L76K on the expansion kit)
static const int PIN_GNSS_RX = 39;     // data from the module into the ESP32
static const int PIN_GNSS_TX = 38;     // data from the ESP32 to the module
static const int PIN_GNSS_EN = 34;     // active LOW
static const int PIN_GNSS_RST = 42;    // LOW for >100 ms resets
static const int PIN_GNSS_WAKE = 40;   // HIGH = keep awake

SX1262 radio = new Module(PIN_LORA_CS, PIN_LORA_DIO1, PIN_LORA_RST, PIN_LORA_BUSY);
U8G2_SSD1306_128X64_NONAME_F_HW_I2C oled(U8G2_R0, PIN_OLED_RST, PIN_OLED_SCL, PIN_OLED_SDA);
HardwareSerial GNSS(1);
Preferences prefs;

static uint32_t mhz(float f) { return (uint32_t)(f * 1000000.0f + 0.5f); }
static uint32_t khz(float f) { return (uint32_t)(f * 1000.0f + 0.5f); }

static const char *MODE_NAMES[MODE_COUNT] = {"SCAN", "GPS", "SKY", "POWER", "SWR", "LISTEN", "BEACON"};

static Mode g_mode = (Mode)DEFAULT_MODE;
static uint16_t g_id = 0;                  // short id from the chip MAC
static volatile bool g_rxFlag = false;
static bool g_kct = false;                 // true = V4.3 KCT8103L front end, false = V4.2 GC1109
static uint32_t g_lastHello = 0;

// Shared layout: left panel x 0..74, divider x 76, right panel x 79..127.
static const int PANEL_W = 75;
static const int RIGHT_X = 79;

// ---------------------------------------------------------------------------
// scan state
#define BPR SCAN_BINS_PER_RANGE
#define WF_ROWS 24
static const float RANGE_MHZ = SCAN_STEP_MHZ * BPR;

static float g_rssi[SCAN_RANGES][BPR];     // latest sweep per range
static float g_peak[SCAN_RANGES][BPR];     // decaying peak hold per range
static bool g_seen[SCAN_RANGES];           // range has been scanned at least once
static float g_rMax[SCAN_RANGES];          // stats per range
static int g_rMaxBin[SCAN_RANGES];
static float g_rFloor[SCAN_RANGES];
static int g_rBusy[SCAN_RANGES];           // percent of busy bins
static float g_wf[WF_ROWS][BPR];           // waterfall of the selected range (row 0 = newest)
static int g_wfCount = 0;
static int g_sel = 0;                      // selected range
static uint32_t g_frame = 0;

// listen state
static const int HIST = PANEL_W;           // one sample per pixel column
static int8_t g_hist[HIST];
static bool g_histLost[HIST];              // packets were lost just before this sample
static int g_histHead = 0;
static int g_histCount = 0;
static uint32_t g_rxOk = 0, g_rxLost = 0, g_rxCrc = 0;
static uint16_t g_lastId = 0;
static uint32_t g_lastSeq = 0;
static bool g_haveSeq = false;
static float g_lastRssi = 0, g_lastSnr = 0;
static uint32_t g_lastRxMs = 0;

// speed profiles (shared by LISTEN and BEACON)
static const Profile PROFILES_TBL[] = BEACON_PROFILES;
static const int PROFILE_N = sizeof(PROFILES_TBL) / sizeof(PROFILES_TBL[0]);
static int g_prof = BEACON_DEFAULT_PROFILE;

static void applyProfile(int idx) {
  radio.standby();
  radio.setSpreadingFactor(PROFILES_TBL[idx].sf);
  radio.setBandwidth(khz(PROFILES_TBL[idx].bw));
}

// beacon state
static uint32_t g_txSeq = 0;
static uint32_t g_lastTxMs = 0;            // when the last transmission finished
static uint32_t g_lastTxStart = 0;         // when it started (for rate measurement)
static float g_rateHz = 0;                 // measured transmit rate
static int g_lastTxState = 0;
static uint32_t g_airUs = 0;               // measured airtime of the last packet
static uint32_t g_nextTxAt = 0, g_waitStart = 0, g_waitTotal = 1;

// Next transmission is `interval` ms after `startMs` (never in the past).
static void scheduleFrom(uint32_t startMs, uint32_t interval) {
  g_waitStart = startMs;
  g_nextTxAt = startMs + interval;
  if ((int32_t)(g_nextTxAt - millis()) < 0) g_nextTxAt = millis();
  g_waitTotal = interval ? interval : 1;
}

static uint32_t g_ledOffAt = 0;

// ---------------------------------------------------------------------------
// button: short press and long press, polled often (also from inside the scan loop)
static BtnEvt g_pendingBtn = BTN_NONE;

static void pollButton() {
  static bool down = false, longFired = false;
  static uint32_t t0 = 0;
  bool cur = (digitalRead(PIN_BUTTON) == LOW);
  uint32_t now = millis();
  if (cur && !down) {
    down = true;
    longFired = false;
    t0 = now;
  } else if (cur && down && !longFired && now - t0 >= LONG_PRESS_MS) {
    longFired = true;
    g_pendingBtn = BTN_LONG;
  } else if (!cur && down) {
    down = false;
    if (!longFired && now - t0 > 30) g_pendingBtn = BTN_SHORT;
  }
}

static BtnEvt takeButton() {
  pollButton();
  BtnEvt e = g_pendingBtn;
  g_pendingBtn = BTN_NONE;
  return e;
}

// ---------------------------------------------------------------------------
// on-screen toast (brief message box), drawn on top by present()
static char g_toast[26] = "";
static uint32_t g_toastUntil = 0;

static void toast(const char *s) {
  strncpy(g_toast, s, sizeof(g_toast) - 1);
  g_toast[sizeof(g_toast) - 1] = 0;
  g_toastUntil = millis() + 900;
}

static void present() {
  if ((int32_t)(g_toastUntil - millis()) > 0) {
    oled.setFont(u8g2_font_5x8_tr);
    int w = (int)strlen(g_toast) * 5 + 8;
    int x = (128 - w) / 2;
    oled.setDrawColor(0);
    oled.drawBox(x - 2, 22, w + 4, 20);
    oled.setDrawColor(1);
    oled.drawFrame(x, 24, w, 16);
    oled.drawStr(x + 4, 35, g_toast);
  }
  oled.sendBuffer();
}

// ---------------------------------------------------------------------------
// GNSS: forward NMEA to USB untouched, and parse what the GPS and SKY pages show.
static const uint32_t GNSS_BAUD_TBL[] = GNSS_BAUDS;
static const int GNSS_BAUD_N = sizeof(GNSS_BAUD_TBL) / sizeof(GNSS_BAUD_TBL[0]);
static int g_gnssBaud = 0;
static char g_nmea[164];
static size_t g_nmeaLen = 0;
static uint32_t g_nmeaLastOk = 0, g_gnssBaudSince = 0, g_gnssWarnAt = 0;

struct Gnss {
  int fix = 0;              // GGA quality: 0 none, 1 GPS, 2 DGPS, ...
  int fixType = 1;          // GSA: 1 none, 2 2D, 3 3D
  int used = 0;             // satellites used (GGA)
  double lat = 0, lon = 0;
  float alt = 0, hdop = 99, pdop = 99, vdop = 99;
  float kmh = 0, course = -1;
  int hh = -1, mi = 0, ss = 0;   // UTC
  int dd = 0, mo = 0, yy = 0;
  char antenna = '?';       // 'O' open, 'K' ok, 'S' short, '?' not reported
  uint32_t lastFixMs = 0;
} g_gps;

struct Sat {
  uint8_t sys;              // 1 GPS, 2 GLONASS, 3 Galileo, 4 BeiDou, 5 QZSS
  uint16_t prn;
  int8_t el;                // degrees, -1 = unknown
  int16_t az;               // degrees, -1 = unknown
  int8_t snr;               // dB-Hz, 0 = not tracked
  uint32_t seen;
};
static const int MAX_SATS = 48;
static Sat g_sats[MAX_SATS];
static int g_nSats = 0;

struct UsedSet { uint16_t prn[12]; uint8_t n; uint32_t t; };
static UsedSet g_usedSet[6];               // index = system id

static uint8_t talkerSys(const char *t) {
  if (t[0] == 'G' && t[1] == 'P') return 1;
  if (t[0] == 'G' && t[1] == 'L') return 2;
  if (t[0] == 'G' && t[1] == 'A') return 3;
  if ((t[0] == 'G' && t[1] == 'B') || (t[0] == 'B' && t[1] == 'D')) return 4;
  if (t[0] == 'G' && t[1] == 'Q') return 5;
  return 0;                                // GN = combined
}

static bool satUsed(uint8_t sys, uint16_t prn) {
  if (sys > 5) return false;
  const UsedSet &u = g_usedSet[sys];
  if (millis() - u.t > 3000) return false;
  for (int i = 0; i < u.n; i++) if (u.prn[i] == prn) return true;
  return false;
}

static int satsInView() {
  int n = 0;
  uint32_t now = millis();
  for (int i = 0; i < g_nSats; i++) if (now - g_sats[i].seen < GNSS_SAT_TIMEOUT_MS) n++;
  return n;
}

static double nmeaDeg(const char *v, const char *hemi) {
  if (!*v) return 0;
  double x = atof(v);
  int d = (int)(x / 100);
  double deg = d + (x - d * 100) / 60.0;
  return (*hemi == 'S' || *hemi == 'W') ? -deg : deg;
}

static bool nmeaChecksumOk(const char *l) {
  const char *star = strrchr(l, '*');
  if (!star || star - l < 2) return false;
  uint8_t c = 0;
  for (const char *p = l + 1; p < star; p++) c ^= (uint8_t)*p;
  return c == (uint8_t)strtol(star + 1, nullptr, 16);
}

static void parseNmea(const char *line) {
  if (!nmeaChecksumOk(line)) return;
  char buf[164];
  strncpy(buf, line, sizeof(buf) - 1);
  buf[sizeof(buf) - 1] = 0;
  char *f[24];
  int n = 0;
  f[n++] = buf;
  for (char *c = buf; *c && n < 24; c++) {
    if (*c == ',' || *c == '*') { *c = 0; f[n++] = c + 1; }
  }
  if (strlen(f[0]) < 6) return;
  const char *talker = f[0] + 1;
  const char *type = f[0] + 3;
  uint32_t now = millis();

  if (!strcmp(type, "TXT")) {
    if (strstr(line, "ANTENNA")) {
      if (strstr(line, "OPEN")) g_gps.antenna = 'O';
      else if (strstr(line, "SHORT")) g_gps.antenna = 'S';
      else if (strstr(line, "OK")) g_gps.antenna = 'K';
    }
  } else if (!strcmp(type, "GGA") && n >= 10) {
    if (strlen(f[1]) >= 6) {
      g_gps.hh = (f[1][0] - '0') * 10 + (f[1][1] - '0');
      g_gps.mi = (f[1][2] - '0') * 10 + (f[1][3] - '0');
      g_gps.ss = (f[1][4] - '0') * 10 + (f[1][5] - '0');
    }
    g_gps.fix = atoi(f[6]);
    g_gps.used = atoi(f[7]);
    if (*f[8]) g_gps.hdop = atof(f[8]);
    if (g_gps.fix > 0 && *f[2] && *f[4]) {
      g_gps.lat = nmeaDeg(f[2], f[3]);
      g_gps.lon = nmeaDeg(f[4], f[5]);
      if (*f[9]) g_gps.alt = atof(f[9]);
      g_gps.lastFixMs = now;
    }
  } else if (!strcmp(type, "RMC") && n >= 10) {
    if (*f[2] == 'A') {
      if (*f[7]) g_gps.kmh = atof(f[7]) * 1.852f;
      g_gps.course = *f[8] ? atof(f[8]) : -1;
    }
    if (strlen(f[9]) >= 6) {
      g_gps.dd = (f[9][0] - '0') * 10 + (f[9][1] - '0');
      g_gps.mo = (f[9][2] - '0') * 10 + (f[9][3] - '0');
      g_gps.yy = (f[9][4] - '0') * 10 + (f[9][5] - '0');
    }
  } else if (!strcmp(type, "GSA") && n >= 18) {
    g_gps.fixType = atoi(f[2]);
    if (*f[15]) g_gps.pdop = atof(f[15]);
    if (*f[16]) g_gps.hdop = atof(f[16]);
    if (*f[17]) g_gps.vdop = atof(f[17]);
    uint8_t sys = talkerSys(talker);
    if (sys == 0 && n >= 20 && *f[18]) sys = (uint8_t)atoi(f[18]);   // NMEA 4.1 system id (field before the checksum)
    if (sys >= 1 && sys <= 5) {
      UsedSet &u = g_usedSet[sys];
      u.n = 0;
      for (int i = 3; i <= 14; i++) if (*f[i] && u.n < 12) u.prn[u.n++] = (uint16_t)atoi(f[i]);
      u.t = now;
    }
  } else if (!strcmp(type, "GSV") && n >= 4) {
    uint8_t sys = talkerSys(talker);
    for (int i = 4; i + 3 < n; i += 4) {
      if (!*f[i]) continue;
      uint16_t prn = (uint16_t)atoi(f[i]);
      int k = 0;
      while (k < g_nSats && !(g_sats[k].sys == sys && g_sats[k].prn == prn)) k++;
      if (k == g_nSats) {
        if (g_nSats < MAX_SATS) g_nSats++;
        else {                               // table full: reuse the stalest entry
          k = 0;
          for (int j = 1; j < MAX_SATS; j++) if (g_sats[j].seen < g_sats[k].seen) k = j;
        }
      }
      Sat &s = g_sats[k];
      s.sys = sys;
      s.prn = prn;
      s.el = *f[i + 1] ? (int8_t)atoi(f[i + 1]) : -1;
      s.az = *f[i + 2] ? (int16_t)atoi(f[i + 2]) : -1;
      s.snr = *f[i + 3] ? (int8_t)atoi(f[i + 3]) : 0;
      s.seen = now;
    }
  }
}

static void gnssBegin() {
  GNSS.end();
  GNSS.setRxBufferSize(2048);
  GNSS.begin(GNSS_BAUD_TBL[g_gnssBaud], SERIAL_8N1, PIN_GNSS_RX, PIN_GNSS_TX);
  g_gnssBaudSince = millis();
  g_nmeaLen = 0;
}

// Forward complete NMEA lines and parse them. Called often, including between scan bins.
static void pumpGnss() {
  while (GNSS.available()) {
    char c = (char)GNSS.read();
    if (c == '\r') continue;
    if (c == '\n') {
      if (g_nmeaLen > 6 && g_nmea[0] == '$') {
        g_nmea[g_nmeaLen] = 0;
        parseNmea(g_nmea);
        g_nmea[g_nmeaLen] = '\n';
        Serial.write((const uint8_t *)g_nmea, g_nmeaLen + 1);
        g_nmeaLastOk = millis();
      }
      g_nmeaLen = 0;
    } else if (g_nmeaLen < sizeof(g_nmea) - 2) {
      if (c == '$') g_nmeaLen = 0;          // resync on a new sentence
      g_nmea[g_nmeaLen++] = c;
    } else {
      g_nmeaLen = 0;                         // garbage or wrong baud
    }
  }
  uint32_t now = millis();
  if (now - g_nmeaLastOk > 6000 && now - g_gnssBaudSince > 6000) {
    g_gnssBaud = (g_gnssBaud + 1) % GNSS_BAUD_N;
    gnssBegin();
  }
  if (now - g_nmeaLastOk > 30000 && now - g_gnssWarnAt > 30000) {
    g_gnssWarnAt = now;
    Serial.print("E,0,gnss: no NMEA on the GNSS connector; check the module is plugged in\n");
  }
}

static bool gnssAlive() { return g_nmeaLastOk && millis() - g_nmeaLastOk < 5000; }

// Keep the background jobs running during waits.
static void idle() {
  pumpGnss();
  pollButton();
}

// ---------------------------------------------------------------------------
// battery
static float g_vbat = 0;                   // volts, 0 = not read yet
static float g_vbatHist[PANEL_W];
static int g_vbatHead = 0, g_vbatCount = 0;
static uint32_t g_batAt = 0, g_batHistAt = 0, g_batJsonAt = 0;
static float g_trend = 0;                  // mV per minute, smoothed
static float g_trendRefV = 0;
static uint32_t g_trendRefMs = 0;

static float batPercent(float v) {
  static const float T[][2] = {{4.20f, 100}, {4.10f, 90}, {4.00f, 80}, {3.90f, 65}, {3.80f, 50},
                               {3.75f, 40},  {3.70f, 30}, {3.65f, 20}, {3.60f, 12}, {3.50f, 5}, {3.30f, 0}};
  if (v >= T[0][0]) return 100;
  for (int i = 1; i < 11; i++) {
    if (v >= T[i][0]) return T[i][1] + (v - T[i][0]) / (T[i - 1][0] - T[i][0]) * (T[i - 1][1] - T[i][1]);
  }
  return 0;
}

// A guess from the voltage and its trend: there is no charger status pin.
static const char *batState() {
  if (g_vbat <= 0) return "--";
  if (g_vbat < 2.5f) return "NO BATT";
  if (g_vbat > 4.35f) return "USB ONLY";
  if (g_trendRefMs && millis() - g_trendRefMs < 120000) return "MEASURING";
  if (g_trend > 3) return "CHARGING";
  if (g_vbat >= 4.15f && g_trend > -1) return "FULL/USB";
  if (g_trend < -1) return "ON BATT";
  return "STEADY";
}

static void readBattery() {
  digitalWrite(PIN_BAT_CTRL, HIGH);
  delayMicroseconds(300);
  uint32_t mv = 0;
  for (int i = 0; i < 8; i++) mv += analogReadMilliVolts(PIN_BAT);
  digitalWrite(PIN_BAT_CTRL, LOW);
  float v = (mv / 8.0f) / 1000.0f * BAT_DIVIDER;
  g_vbat = g_vbat > 0 ? g_vbat * 0.7f + v * 0.3f : v;

  uint32_t now = millis();
  if (!g_trendRefMs) { g_trendRefMs = now; g_trendRefV = g_vbat; }
  if (now - g_trendRefMs >= 60000) {        // trend over the last minute, smoothed
    float t = (g_vbat - g_trendRefV) * 1000.0f / ((now - g_trendRefMs) / 60000.0f);
    g_trend = g_trend * 0.5f + t * 0.5f;
    g_trendRefMs = now;
    g_trendRefV = g_vbat;
  }
}

static void serviceBattery() {
  uint32_t now = millis();
  if (now - g_batAt >= BAT_EVERY_MS || !g_batAt) {
    g_batAt = now;
    readBattery();
  }
  if (now - g_batHistAt >= BAT_HIST_EVERY_MS) {
    g_batHistAt = now;
    g_vbatHist[g_vbatHead] = g_vbat;
    g_vbatHead = (g_vbatHead + 1) % PANEL_W;
    if (g_vbatCount < PANEL_W) g_vbatCount++;
  }
  if (now - g_batJsonAt >= 5000 && Serial.availableForWrite() >= 96) {
    g_batJsonAt = now;
    Serial.printf("{\"type\":\"power\",\"v\":%.3f,\"pct\":%.0f,\"trend_mv_min\":%.1f,\"state\":\"%s\"}\n",
                  g_vbat, batPercent(g_vbat), g_trend, batState());
  }
}

// ---------------------------------------------------------------------------
// SWR estimate state
static float g_swrBase = NAN;              // saved baseline reference level, dBm
static float g_swrRef = NAN;               // smoothed reference level, dBm
static float g_swrRaw[20];
static int g_swrRawN = 0, g_swrRawHead = 0;
static float g_swrFloor = NAN;
static bool g_swrRefOk = false;
static int8_t g_swrHist[PANEL_W];          // (ref - base) in dB, for the graph
static int g_swrHistHead = 0, g_swrHistCount = 0;
static uint32_t g_swrJsonAt = 0;


static SwrEst swrEstimate() {
  SwrEst e = {false, 0, 0, 1, 99, 0};
  if (!g_swrRefOk || isnan(g_swrBase) || isnan(g_swrRef)) return e;
  float mean = 0;
  for (int i = 0; i < g_swrRawN; i++) mean += g_swrRaw[i];
  mean /= g_swrRawN;
  float var = 0;
  for (int i = 0; i < g_swrRawN; i++) var += (g_swrRaw[i] - mean) * (g_swrRaw[i] - mean);
  e.sd = g_swrRawN > 1 ? sqrtf(var / (g_swrRawN - 1)) : 0;
  e.loss = g_swrBase - g_swrRef;            // mismatch loss, if that's all it is
  float L = e.loss < 0 ? 0 : e.loss;
  float g2 = 1.0f - powf(10.0f, -L / 10.0f);
  e.gamma = sqrtf(g2 < 0 ? 0 : g2);
  if (e.gamma > 0.999f) e.gamma = 0.999f;
  e.swr = (1 + e.gamma) / (1 - e.gamma);
  e.rl = e.gamma > 0.0001f ? -20.0f * log10f(e.gamma) : 99;
  e.ok = true;
  return e;
}

static const char *swrVerdict(const SwrEst &e) {
  if (isnan(g_swrBase)) return "NO BASE";
  if (!g_swrRefOk) return "NO REF";
  if (e.loss > 15) return "ANT OFF?";
  if (e.sd > 2.5f) return "UNSTABLE";
  if (e.swr < 1.5f) return "GOOD";
  if (e.swr < 2.0f) return "OK";
  if (e.swr < 3.0f) return "POOR";
  return "BAD";
}

// Called after the reference range has been swept.
static void swrUpdate() {
  int r = SWR_REF_RANGE;
  float v[BPR];
  memcpy(v, g_rssi[r], sizeof(v));
  for (int a = 1; a < BPR; a++) {           // sort descending
    float x = v[a];
    int b = a - 1;
    while (b >= 0 && v[b] < x) { v[b + 1] = v[b]; b--; }
    v[b + 1] = x;
  }
  float top = 0;
  for (int i = 0; i < SWR_REF_TOPN; i++) top += v[i];
  top /= SWR_REF_TOPN;
  g_swrFloor = v[BPR / 2];
  g_swrRefOk = top - g_swrFloor >= SWR_MIN_SNR_DB;
  if (!g_swrRefOk) return;
  g_swrRef = isnan(g_swrRef) ? top : g_swrRef * (1 - SWR_SMOOTH) + top * SWR_SMOOTH;
  g_swrRaw[g_swrRawHead] = top;
  g_swrRawHead = (g_swrRawHead + 1) % 20;
  if (g_swrRawN < 20) g_swrRawN++;
  if (!isnan(g_swrBase)) {
    g_swrHist[g_swrHistHead] = (int8_t)constrain((int)lroundf(g_swrRef - g_swrBase), -60, 20);
    g_swrHistHead = (g_swrHistHead + 1) % PANEL_W;
    if (g_swrHistCount < PANEL_W) g_swrHistCount++;
  }
}

static void swrReport() {
  if (millis() - g_swrJsonAt < 1000 || Serial.availableForWrite() < 200) return;
  g_swrJsonAt = millis();
  SwrEst e = swrEstimate();
  const char *st = swrVerdict(e);
  if (e.ok) {
    Serial.printf("{\"type\":\"swr\",\"swr\":%.2f,\"loss_db\":%.2f,\"rl_db\":%.1f,\"gamma\":%.3f,\"ref_dbm\":%.1f,"
                  "\"base_dbm\":%.1f,\"sd_db\":%.2f,\"state\":\"%s\"}\n",
                  e.swr, e.loss, e.rl, e.gamma, g_swrRef, g_swrBase, e.sd, st);
  } else {
    Serial.printf("{\"type\":\"swr\",\"ref_dbm\":%.1f,\"floor_dbm\":%.1f,\"state\":\"%s\"}\n",
                  isnan(g_swrRef) ? -999.0f : g_swrRef, isnan(g_swrFloor) ? -999.0f : g_swrFloor, st);
  }
}

static void swrSaveBaseline() {
  if (!g_swrRefOk || isnan(g_swrRef)) {
    toast("NO REF SIGNAL");
    return;
  }
  g_swrBase = g_swrRef;
  prefs.putFloat("swrbase", g_swrBase);
  g_swrHistCount = 0;
  char b[26];
  snprintf(b, sizeof(b), "BASELINE %.1f dBm", g_swrBase);
  toast(b);
  Serial.printf("E,%lu,swr baseline %.1f dBm\n", (unsigned long)millis(), g_swrBase);
}

// ---------------------------------------------------------------------------
static void IRAM_ATTR onPacket() { g_rxFlag = true; }

static void ledPulse() {
  digitalWrite(PIN_LED, HIGH);
  g_ledOffAt = millis() + 40;
}

// Front end: power it, detect which chip it is (as Meshtastic does: the KCT8103L pulls
// CSD high, the GC1109 doesn't), then drive only that chip's pins.
static void femInit() {
  pinMode(PIN_FEM_POWER, OUTPUT);
  digitalWrite(PIN_FEM_POWER, HIGH);
  delay(5);
  pinMode(PIN_FEM_CSD, INPUT);
  g_kct = digitalRead(PIN_FEM_CSD) == HIGH;
  pinMode(PIN_FEM_CSD, OUTPUT);
  digitalWrite(PIN_FEM_CSD, HIGH);
  if (g_kct) {
    pinMode(PIN_FEM_CTX, OUTPUT);
    digitalWrite(PIN_FEM_CTX, LOW);        // RX through the LNA
  } else {
    pinMode(PIN_FEM_CPS, OUTPUT);
    digitalWrite(PIN_FEM_CPS, LOW);        // PA bypass until we transmit
  }
}

static void femSetTx(bool tx) {
  if (g_kct) digitalWrite(PIN_FEM_CTX, tx ? HIGH : LOW);
  else digitalWrite(PIN_FEM_CPS, (tx && FEM_USE_PA) ? HIGH : LOW);
}

static bool radioInit() {
  SPI.begin(PIN_LORA_SCK, PIN_LORA_MISO, PIN_LORA_MOSI, PIN_LORA_CS);
  radio.tcxoVoltage = RadioLibTCXOVoltage_t::Voltage1V8;   // TCXO powered from DIO3
  ConfigLoRa_t cfg;
  cfg.frequency = mhz(LORA_FREQ_MHZ);
  cfg.bandwidth = khz(LORA_BW_KHZ);
  cfg.spreadingFactor = LORA_SF;
  cfg.codingRate = LORA_CR;
  cfg.syncWord = LORA_SYNC_WORD;
  cfg.power = LORA_POWER_DBM;
  cfg.preambleLength = LORA_PREAMBLE;
  int st = radio.begin(cfg);
  if (st != RADIOLIB_ERR_NONE) {
    Serial.printf("E,%lu,radio begin failed code %d\n", (unsigned long)millis(), st);
    return false;
  }
  radio.setDio2AsRfSwitch(true);
  radio.setStandbyXOSC(true);              // keep the TCXO running: otherwise each RX start waits ~6 ms
  radio.setRxBoostedGainMode(true);
  radio.setDio1Action(onPacket);
  return true;
}

static void resetWaterfall() {
  g_wfCount = 0;
  memset(g_wf, 0, sizeof(g_wf));
}

static bool modeSweeps(Mode m) { return m != MODE_LISTEN && m != MODE_BEACON; }

static void enterMode(Mode m) {
  g_mode = m;
  g_rxFlag = false;
  femSetTx(false);
  radio.standby();
  radio.setFrequency(mhz(LORA_FREQ_MHZ));
  applyProfile(modeSweeps(m) ? 0 : g_prof);   // scanning always uses the base 125 kHz bandwidth
  if (m == MODE_LISTEN) radio.startReceive();
  if (m == MODE_SCAN) resetWaterfall();
  if (m == MODE_BEACON) {
    g_lastTxStart = 0;
    g_rateHz = 0;
    scheduleFrom(millis(), 1500);   // "armed" delay: time to long-press away if no antenna is fitted
  }
#if REMEMBER_PAGE
  if (m != MODE_BEACON) prefs.putUChar("page", (uint8_t)m);
#endif
  Serial.printf("E,%lu,mode %s\n", (unsigned long)millis(), MODE_NAMES[m]);
}

// ---------------------------------------------------------------------------
// shared helpers
static float clamp01(float v) { return v < 0 ? 0 : (v > 1 ? 1 : v); }
static float norm(float rssi) { return clamp01((rssi - SCAN_LO_DBM) / (SCAN_HI_DBM - SCAN_LO_DBM)); }
static float normL(float rssi) { return clamp01((rssi - LISTEN_LO_DBM) / (LISTEN_HI_DBM - LISTEN_LO_DBM)); }

// Draw the standard page header: title text, activity dot at the right, rule, panel divider.
static void drawHeader(const char *title, bool active) {
  oled.setFont(u8g2_font_5x8_tr);
  oled.drawStr(0, 7, title);
  if (active) oled.drawDisc(121, 4, 3);
  else oled.drawCircle(121, 4, 3);
  oled.drawHLine(0, 9, 128);
  oled.drawVLine(76, 10, 54);
}

static void rightLine(int y, const char *s) { oled.drawStr(RIGHT_X, y, s); }

// ---------------------------------------------------------------------------
// SCAN helpers
static inline float rangeStart(int r) { return SCAN_START_MHZ + r * RANGE_MHZ; }

static void updateStats(int r) {
  float tmp[BPR];
  float mx = -200;
  int mxi = 0;
  for (int i = 0; i < BPR; i++) {
    tmp[i] = g_rssi[r][i];
    if (tmp[i] > mx) { mx = tmp[i]; mxi = i; }
  }
  for (int a = 1; a < BPR; a++) {            // insertion sort for the median
    float v = tmp[a];
    int b = a - 1;
    while (b >= 0 && tmp[b] > v) { tmp[b + 1] = tmp[b]; b--; }
    tmp[b + 1] = v;
  }
  float fl = tmp[BPR / 2];
  int busy = 0;
  for (int i = 0; i < BPR; i++) if (g_rssi[r][i] > fl + SCAN_BUSY_MARGIN_DB) busy++;
  g_rMax[r] = mx;
  g_rMaxBin[r] = mxi;
  g_rFloor[r] = fl;
  g_rBusy[r] = busy * 100 / BPR;
}

static void pushWaterfall(int r) {
  memmove(&g_wf[1][0], &g_wf[0][0], sizeof(float) * BPR * (WF_ROWS - 1));
  memcpy(&g_wf[0][0], g_rssi[r], sizeof(float) * BPR);
  if (g_wfCount < WF_ROWS) g_wfCount++;
}

// One bin: tune, start receiving, wait for the RSSI average to settle, average a few reads.
static float binRssi(float f) {
  radio.standby(RADIOLIB_SX126X_STANDBY_XOSC);
  radio.setFrequency(mhz(f), true);         // image already calibrated for this band
  radio.startReceive();
  uint32_t t0 = micros();
  while (micros() - t0 < SCAN_SETTLE_US) idle();
  float sum = 0;
  for (int s = 0; s < SCAN_SAMPLES; s++) {
    sum += radio.getRSSI(false);
    delayMicroseconds(SCAN_SAMPLE_GAP_US);
  }
  return sum / SCAN_SAMPLES;
}

// Sweep one range, one bin at a time.
static void scanRange(int r, bool toWaterfall) {
  float start = rangeStart(r);
  for (int i = 0; i < BPR; i++) {
    float best = binRssi(start + SCAN_STEP_MHZ * i);
    g_rssi[r][i] = best;
    if (!g_seen[r] || best > g_peak[r][i]) g_peak[r][i] = best;
    else g_peak[r][i] -= 0.4f;                 // slow peak decay
  }
  radio.standby();
  g_seen[r] = true;
  updateStats(r);
  if (toWaterfall) pushWaterfall(r);
  if (r == SWR_REF_RANGE) swrUpdate();

  char line[200];
  int n = snprintf(line, sizeof(line), "S,%lu,%.1f,%.2f,%d", (unsigned long)millis(), start, SCAN_STEP_MHZ, BPR);
  for (int i = 0; i < BPR; i++) n += snprintf(line + n, sizeof(line) - n, ",%d", (int)lroundf(g_rssi[r][i]));
  line[n++] = '\n';
  Serial.write((const uint8_t *)line, n);
}

// Pages other than SCAN sweep one range per frame, round robin.
static void backgroundSweep() {
  static int rr = 0;
  rr = (rr + 1) % SCAN_RANGES;
  scanRange(rr, false);
}

// ---------------------------------------------------------------------------
// SCAN drawing: left panel = header ticks, spectrum (y12-37), waterfall (y40-63);
// right panel = stats and the all-ranges map.
static const int SPEC_BASE = 37;           // spectrum baseline y
static const int SPEC_H = 26;
static const int WF_TOP = 40;

static float interp(const float *a, int x) {
  float pos = (x + 0.5f) / 3.0f - 0.5f;
  if (pos < 0) pos = 0;
  if (pos > BPR - 1) pos = BPR - 1;
  int i = (int)pos;
  float fr = pos - i;
  int j = (i + 1 < BPR) ? i + 1 : i;
  return a[i] * (1 - fr) + a[j] * fr;
}

static const uint8_t BAYER4[4][4] = {{0, 8, 2, 10}, {12, 4, 14, 6}, {3, 11, 1, 9}, {15, 7, 13, 5}};

static void drawScan() {
  char line[24];
  oled.clearBuffer();
  oled.setFont(u8g2_font_5x8_tr);

  // header: range edges and ticks every MHz
  float rs = rangeStart(g_sel);
  snprintf(line, sizeof(line), "%.0f", rs);
  oled.drawStr(0, 7, line);
  snprintf(line, sizeof(line), "%.0f", rs + RANGE_MHZ);
  oled.drawStr(PANEL_W - 15, 7, line);
  oled.drawStr(30, 7, "MHz");
  for (int b = 0; b < BPR; b += 5) {
    int x = b * 3 + 1;
    oled.drawVLine(x, 9, 2);
  }

  // spectrum: smooth bars + dotted peak hold
  for (int x = 0; x < PANEL_W; x++) {
    int h = (int)(norm(interp(g_rssi[g_sel], x)) * SPEC_H + 0.5f);
    if (h > 0) oled.drawVLine(x, SPEC_BASE + 1 - h, h);
    if ((x & 1) == 0) {
      int hp = (int)(norm(interp(g_peak[g_sel], x)) * SPEC_H + 0.5f);
      oled.drawPixel(x, SPEC_BASE - hp);
    }
  }
  oled.drawHLine(0, SPEC_BASE + 1, PANEL_W);

  // dotted marker on the configured link channel, if it falls in this range
  if (LORA_FREQ_MHZ >= rs && LORA_FREQ_MHZ < rs + RANGE_MHZ) {
    int x = (int)(((LORA_FREQ_MHZ - rs) / SCAN_STEP_MHZ + 0.5f) * 3.0f);
    for (int y = 12; y <= SPEC_BASE; y += 3) oled.drawPixel(x, y);
    oled.drawTriangle(x - 2, 9, x + 2, 9, x, 12);
  }

  // waterfall: ordered-dither grayscale, newest row on top
  for (int r = 0; r < g_wfCount; r++) {
    int y = WF_TOP + r;
    for (int x = 0; x < PANEL_W; x++) {
      float L = norm(interp(g_wf[r], x)) * 16.0f;
      if (L > BAYER4[y & 3][x & 3]) oled.drawPixel(x, y);
    }
  }

  oled.drawVLine(76, 0, 64);

  // right panel stats
  float pkF = rs + SCAN_STEP_MHZ * g_rMaxBin[g_sel];
  snprintf(line, sizeof(line), "RNG %d/%d", g_sel + 1, SCAN_RANGES);
  rightLine(7, line);
  snprintf(line, sizeof(line), "PK %.1f", pkF);
  rightLine(16, line);
  snprintf(line, sizeof(line), "%d dBm", (int)g_rMax[g_sel]);
  rightLine(25, line);
  snprintf(line, sizeof(line), "FLR %d", (int)g_rFloor[g_sel]);
  rightLine(34, line);
  snprintf(line, sizeof(line), "BSY %d%%", g_rBusy[g_sel]);
  rightLine(43, line);

  // map of all ranges: bar = strongest signal seen in that range; selected one is solid
  for (int r = 0; r < SCAN_RANGES; r++) {
    int x0 = RIGHT_X + r * 10;
    if (g_seen[r]) {
      int h = (int)(norm(g_rMax[r]) * 15.0f + 0.5f);
      if (h < 2) h = 2;
      if (r == g_sel) oled.drawBox(x0, 63 - h + 1, 8, h);
      else oled.drawFrame(x0, 63 - h + 1, 8, h);
    } else {
      oled.drawHLine(x0, 63, 8);
    }
    float a = rangeStart(r);
    if (LORA_FREQ_MHZ >= a && LORA_FREQ_MHZ < a + RANGE_MHZ) {
      oled.drawPixel(x0 + 3, 46);              // dot over the range that holds the link channel
      oled.drawPixel(x0 + 4, 46);
    }
  }
  present();
}

// ---------------------------------------------------------------------------
// GPS: position and motion. Left = values, right = UTC, compass with course, fix age.
static void gnssReason(char *out, size_t n) {
  if (!gnssAlive()) snprintf(out, n, "NO GNSS DATA");
  else if (g_gps.antenna == 'O') snprintf(out, n, "ANTENNA OPEN");
  else if (g_gps.antenna == 'S') snprintf(out, n, "ANTENNA SHORT");
  else snprintf(out, n, "SEARCHING %d SAT", satsInView());
}

static void drawCompass(int cx, int cy, int r, float course, bool moving) {
  oled.drawCircle(cx, cy, r);
  for (int a = 0; a < 360; a += 45) {
    float t = a * DEG_TO_RAD;
    int len = (a % 90) ? 1 : 3;
    oled.drawLine(cx + sinf(t) * (r - len), cy - cosf(t) * (r - len), cx + sinf(t) * r, cy - cosf(t) * r);
  }
  oled.setFont(u8g2_font_4x6_tr);
  oled.drawStr(cx - 1, cy - r - 1, "N");
  if (moving && course >= 0) {
    // needle from the opposite rim to an arrow head pointing along the course
    float dx = sinf(course * DEG_TO_RAD), dy = -cosf(course * DEG_TO_RAD);
    int tx = cx + dx * (r - 2), ty = cy + dy * (r - 2);
    int bx = cx - dx * (r - 5), by = cy - dy * (r - 5);
    int hx = cx + dx * (r - 7), hy = cy + dy * (r - 7);
    oled.drawLine(bx, by, tx, ty);
    oled.drawTriangle(tx, ty, hx - dy * 3, hy + dx * 3, hx + dy * 3, hy - dx * 3);
  } else {
    oled.drawDisc(cx, cy, 2);
  }
}

static void drawGps() {
  char line[28];
  uint32_t now = millis();
  bool fix = g_gps.fix > 0 && now - g_gps.lastFixMs < 5000;
  oled.clearBuffer();
  const char *ft = !fix ? "NO FIX" : (g_gps.fixType >= 3 ? "3D FIX" : "2D FIX");
  snprintf(line, sizeof(line), "GPS  %s", ft);
  drawHeader(line, gnssAlive() && (now / 500) % 2);

  oled.setFont(u8g2_font_5x8_tr);
  if (fix) {
    snprintf(line, sizeof(line), "LAT %10.5f", g_gps.lat);
    oled.drawStr(0, 18, line);
    snprintf(line, sizeof(line), "LON %10.5f", g_gps.lon);
    oled.drawStr(0, 27, line);
    snprintf(line, sizeof(line), "ALT %6.1f m", g_gps.alt);
    oled.drawStr(0, 36, line);
    snprintf(line, sizeof(line), "SPD %5.1f km/h", g_gps.kmh);
    oled.drawStr(0, 45, line);
    snprintf(line, sizeof(line), "HDOP %.1f SAT %d", g_gps.hdop, g_gps.used);
    oled.drawStr(0, 54, line);
    snprintf(line, sizeof(line), "AGE %lus", (unsigned long)((now - g_gps.lastFixMs) / 1000));
    oled.drawStr(0, 63, line);
  } else {
    oled.setFont(u8g2_font_logisoso16_tf);
    oled.drawStr(0, 30, "NO FIX");
    oled.setFont(u8g2_font_5x8_tr);
    gnssReason(line, sizeof(line));
    oled.drawStr(0, 42, line);
    if (g_gps.antenna == 'O') oled.drawStr(0, 51, "check GNSS antenna");
    else if (gnssAlive()) oled.drawStr(0, 51, "needs open sky");
    snprintf(line, sizeof(line), "IN VIEW %d", satsInView());
    oled.drawStr(0, 63, line);
  }

  // right panel: UTC, date, compass
  oled.setFont(u8g2_font_5x8_tr);
  if (g_gps.hh >= 0) {
    snprintf(line, sizeof(line), "%02d:%02d:%02d", g_gps.hh, g_gps.mi, g_gps.ss);
    rightLine(18, line);
  } else {
    rightLine(18, "--:--:--");
  }
  if (g_gps.yy) {
    snprintf(line, sizeof(line), "%02d/%02d/%02d", g_gps.dd, g_gps.mo, g_gps.yy);
    rightLine(27, line);
  }
  bool moving = fix && g_gps.kmh > 1.5f;
  drawCompass(102, 46, 13, g_gps.course, moving);
  oled.setFont(u8g2_font_5x8_tr);
  if (moving) {
    snprintf(line, sizeof(line), "%03d", (int)g_gps.course);
    oled.drawStr(RIGHT_X, 63, line);
  }
  present();
}

// ---------------------------------------------------------------------------
// SKY: sky plot (left), status and signal bars (right).
static void drawSky() {
  char line[28];
  uint32_t now = millis();
  int inView = satsInView();
  oled.clearBuffer();
  snprintf(line, sizeof(line), "SKY  %d USED / %d SEEN", g_gps.used, inView);
  drawHeader(line, gnssAlive() && (now / 500) % 2);

  // sky plot: horizon circle, 45 degree ring, cross; zenith in the middle, north up
  const int cx = 37, cy = 37, R = 25;
  oled.drawCircle(cx, cy, R);
  for (int a = 0; a < 360; a += 15) {
    float t = a * DEG_TO_RAD;
    oled.drawPixel(cx + sinf(t) * (R / 2), cy - cosf(t) * (R / 2));
  }
  for (int d = -R; d <= R; d += 3) {
    oled.drawPixel(cx + d, cy);
    oled.drawPixel(cx, cy + d);
  }
  oled.setFont(u8g2_font_4x6_tr);
  oled.drawStr(cx - 1, cy - R + 5, "N");

  // satellites: filled = used in the fix, hollow = tracked, dot = seen without signal
  struct Bar { int8_t snr; bool used; };
  Bar bars[16];
  int nb = 0;
  for (int i = 0; i < g_nSats; i++) {
    const Sat &s = g_sats[i];
    if (now - s.seen >= GNSS_SAT_TIMEOUT_MS) continue;
    bool used = satUsed(s.sys, s.prn);
    if (s.el >= 0 && s.az >= 0) {
      float rr = R * (90 - s.el) / 90.0f;
      float t = s.az * DEG_TO_RAD;
      int x = cx + sinf(t) * rr, y = cy - cosf(t) * rr;
      if (used) oled.drawBox(x - 1, y - 1, 3, 3);
      else if (s.snr > 0) oled.drawFrame(x - 1, y - 1, 3, 3);
      else oled.drawPixel(x, y);
    }
    if (s.snr > 0) {                         // keep the 9 strongest for the bars
      Bar b = {s.snr, used};
      if (nb < 9) bars[nb++] = b;
      else {
        int k = 0;
        for (int j = 1; j < nb; j++) if (bars[j].snr < bars[k].snr) k = j;
        if (b.snr > bars[k].snr) bars[k] = b;
      }
    }
  }

  // right panel: fix, DOP, antenna, then signal bars (0-50 dB-Hz)
  oled.setFont(u8g2_font_5x8_tr);
  bool fix = g_gps.fix > 0 && now - g_gps.lastFixMs < 5000;
  snprintf(line, sizeof(line), "FIX %s", !fix ? "NONE" : (g_gps.fixType >= 3 ? "3D" : "2D"));
  rightLine(18, line);
  if (g_gps.pdop < 50) snprintf(line, sizeof(line), "PDOP %.1f", g_gps.pdop);
  else snprintf(line, sizeof(line), "PDOP --");
  rightLine(27, line);
  const char *ant = g_gps.antenna == 'O' ? "OPEN" : g_gps.antenna == 'S' ? "SHORT" : g_gps.antenna == 'K' ? "OK" : "?";
  snprintf(line, sizeof(line), "ANT %s", gnssAlive() ? ant : "--");
  rightLine(36, line);
  for (int a = 1; a < nb; a++) {             // strongest first
    Bar b = bars[a];
    int k = a - 1;
    while (k >= 0 && bars[k].snr < b.snr) { bars[k + 1] = bars[k]; k--; }
    bars[k + 1] = b;
  }
  oled.drawHLine(RIGHT_X, 63, 48);
  for (int i = 0; i < nb; i++) {
    int h = constrain(bars[i].snr * 22 / 50, 1, 22);
    int x = RIGHT_X + i * 5;
    if (bars[i].used) oled.drawBox(x, 63 - h, 4, h);
    else oled.drawFrame(x, 63 - h, 4, h);
  }
  if (!nb) oled.drawStr(RIGHT_X, 57, gnssAlive() ? "NO SIGNAL" : "NO DATA");
  present();
}

// ---------------------------------------------------------------------------
// POWER: battery voltage, charge estimate, trend, graph.
static void drawPower() {
  char line[28];
  uint32_t now = millis();
  oled.clearBuffer();
  const char *st = batState();
  snprintf(line, sizeof(line), "POWER  %s", st);
  drawHeader(line, !strcmp(st, "CHARGING") && (now / 500) % 2);

  float pct = batPercent(g_vbat);
  oled.setFont(u8g2_font_logisoso16_tf);
  snprintf(line, sizeof(line), "%.2f", g_vbat);
  oled.drawStr(0, 29, line);
  int w = oled.getStrWidth(line);
  oled.setFont(u8g2_font_5x8_tr);
  oled.drawStr(w + 3, 29, "V");

  // battery icon with fill
  oled.drawFrame(0, 32, 70, 7);
  oled.drawBox(70, 34, 2, 3);
  oled.drawBox(1, 33, (int)(pct / 100.0f * 68), 5);

  // voltage graph, last ~6 min, auto-scaled with at least 0.1 V of range
  if (g_vbatCount > 1) {
    float lo = 9, hi = 0;
    for (int i = 0; i < g_vbatCount; i++) {
      float v = g_vbatHist[(g_vbatHead - g_vbatCount + i + PANEL_W) % PANEL_W];
      lo = min(lo, v);
      hi = max(hi, v);
    }
    float mid = (lo + hi) / 2, half = max((hi - lo) / 2, 0.05f);
    lo = mid - half;
    hi = mid + half;
    int px = -1, py = -1;
    for (int i = 0; i < g_vbatCount; i++) {
      float v = g_vbatHist[(g_vbatHead - g_vbatCount + i + PANEL_W) % PANEL_W];
      int x = PANEL_W - g_vbatCount + i;
      int y = 63 - (int)((v - lo) / (hi - lo) * 20 + 0.5f);
      if (px >= 0) oled.drawLine(px, py, x, y);
      px = x;
      py = y;
    }
  } else {
    oled.drawStr(0, 56, "graph fills in");
  }
  for (int x = 0; x < PANEL_W; x += 4) oled.drawPixel(x, 42);

  // right panel
  snprintf(line, sizeof(line), "%3.0f %%", pct);
  rightLine(18, line);
  if (g_trendRefMs && g_trend != 0) snprintf(line, sizeof(line), "%+.0f mV/m", g_trend);
  else snprintf(line, sizeof(line), "TRD --");
  rightLine(27, line);
  if (g_trend < -0.5f && g_vbat > 3.3f) {    // rough time left at the current rate
    float mins = (g_vbat - 3.3f) * 1000.0f / -g_trend;
    if (mins > 5999) mins = 5999;
    snprintf(line, sizeof(line), "~%dh%02dm", (int)mins / 60, (int)mins % 60);
  } else {
    snprintf(line, sizeof(line), "LEFT --");
  }
  rightLine(36, line);
  uint32_t up = now / 1000;
  snprintf(line, sizeof(line), "UP %luh%02lu", (unsigned long)(up / 3600), (unsigned long)((up / 60) % 60));
  rightLine(45, line);
  rightLine(54, "est. from");
  rightLine(63, "voltage");
  present();
}

// ---------------------------------------------------------------------------
// SWR: estimate from how far the reference signal sits below the saved baseline.
// SWR gauge positions: log scale from 1.0 to 6.0.
static int swrX(float s, int w) { return (int)(clamp01(logf(s) / logf(6.0f)) * w); }

static void drawSwr() {
  char line[28];
  SwrEst e = swrEstimate();
  const char *verdict = swrVerdict(e);
  oled.clearBuffer();
  snprintf(line, sizeof(line), "SWR EST  %s", verdict);
  drawHeader(line, g_swrRefOk);

  if (isnan(g_swrBase)) {
    oled.setFont(u8g2_font_6x10_tr);
    oled.drawStr(0, 22, "NO BASELINE");
    oled.setFont(u8g2_font_5x8_tr);
    oled.drawStr(0, 33, "Fit your best");
    oled.drawStr(0, 42, "antenna, then");
    oled.drawStr(0, 51, "short-press PRG");
    oled.drawStr(0, 60, "to save it.");
  } else if (!e.ok) {
    oled.setFont(u8g2_font_6x10_tr);
    oled.drawStr(0, 22, "NO REFERENCE");
    oled.setFont(u8g2_font_5x8_tr);
    oled.drawStr(0, 33, "nothing steady");
    snprintf(line, sizeof(line), "%.0f-%.0f MHz", rangeStart(SWR_REF_RANGE), rangeStart(SWR_REF_RANGE) + RANGE_MHZ);
    oled.drawStr(0, 42, line);
    oled.drawStr(0, 51, "see SWR_REF_RANGE");
  } else {
    // big value
    oled.setFont(u8g2_font_logisoso16_tf);
    if (e.swr >= 9.95f) snprintf(line, sizeof(line), ">10");
    else snprintf(line, sizeof(line), "%.1f", e.swr);
    oled.drawStr(0, 29, line);
    int w = oled.getStrWidth(line);
    oled.setFont(u8g2_font_5x8_tr);
    oled.drawStr(w + 2, 29, ":1");
    // gauge: 1.0 .. 6.0 on a log scale, ticks at 1.5 / 2 / 3 / 5, uncertainty whiskers
    oled.drawFrame(0, 31, PANEL_W, 5);
    oled.drawBox(1, 32, max(1, swrX(e.swr, PANEL_W - 2)), 3);
    const float ticks[] = {1.5f, 2.0f, 3.0f, 5.0f};
    for (float t : ticks) oled.drawVLine(1 + swrX(t, PANEL_W - 2), 36, 2);
    // graph of (reference - baseline) dB: +5 at the top, -15 at the bottom, baseline dotted
    const int gTop = 41, gH = 22;
    auto gy = [&](float d) { return gTop + (int)((5.0f - constrain(d, -15.0f, 5.0f)) / 20.0f * gH); };
    for (int x = 0; x < PANEL_W; x += 3) oled.drawPixel(x, gy(0));
    int px = -1, py = -1;
    for (int i = 0; i < g_swrHistCount; i++) {
      int x = PANEL_W - g_swrHistCount + i;
      int y = gy(g_swrHist[(g_swrHistHead - g_swrHistCount + i + PANEL_W) % PANEL_W]);
      if (px >= 0) oled.drawLine(px, py, x, y);
      px = x;
      py = y;
    }
  }

  // right panel
  oled.setFont(u8g2_font_5x8_tr);
  if (!isnan(g_swrRef)) snprintf(line, sizeof(line), "REF %.0f", g_swrRef);
  else snprintf(line, sizeof(line), "REF --");
  rightLine(18, line);
  if (!isnan(g_swrBase)) snprintf(line, sizeof(line), "BAS %.0f", g_swrBase);
  else snprintf(line, sizeof(line), "BAS --");
  rightLine(27, line);
  if (e.ok) {
    snprintf(line, sizeof(line), "LOS %.1fdB", e.loss < 0 ? 0 : e.loss);
    rightLine(36, line);
    if (e.rl < 50) snprintf(line, sizeof(line), "RL %.0fdB", e.rl);
    else snprintf(line, sizeof(line), "RL >50dB");
    rightLine(45, line);
    snprintf(line, sizeof(line), "SD %.1fdB", e.sd);
    rightLine(54, line);
  } else if (!isnan(g_swrFloor)) {
    snprintf(line, sizeof(line), "FLR %.0f", g_swrFloor);
    rightLine(36, line);
  }
  rightLine(63, "rx-based");
  present();
}

// ---------------------------------------------------------------------------
// LISTEN
static void handlePacket() {
  char buf[64];
  size_t len = radio.getPacketLength();
  if (len > sizeof(buf) - 1) len = sizeof(buf) - 1;
  int st = radio.readData((uint8_t *)buf, len);
  buf[len] = 0;
  float rssi = radio.getRSSI();
  float snr = radio.getSNR();
  radio.startReceive();

  if (st == RADIOLIB_ERR_CRC_MISMATCH) {
    g_rxCrc++;
    Serial.printf("E,%lu,crc error\n", (unsigned long)millis());
    return;
  }
  if (st != RADIOLIB_ERR_NONE) {
    Serial.printf("E,%lu,read error %d\n", (unsigned long)millis(), st);
    return;
  }

  unsigned int id = 0;
  unsigned long seq = 0, upt = 0;
  if (sscanf(buf, "LRT,%x,%lu,%lu", &id, &seq, &upt) != 3) {
    Serial.printf("E,%lu,foreign packet len %u\n", (unsigned long)millis(), (unsigned)len);
    return;
  }

  uint32_t lost = 0;
  if (g_haveSeq && id == g_lastId && seq > g_lastSeq) lost = seq - g_lastSeq - 1;
  g_rxLost += lost;
  g_lastId = id;
  g_lastSeq = seq;
  g_haveSeq = true;
  g_rxOk++;
  g_lastRssi = rssi;
  g_lastSnr = snr;
  g_lastRxMs = millis();

  g_hist[g_histHead] = (int8_t)constrain((int)rssi, -128, 0);
  g_histLost[g_histHead] = lost > 0;
  g_histHead = (g_histHead + 1) % HIST;
  if (g_histCount < HIST) g_histCount++;

  ledPulse();
  if (Serial.availableForWrite() >= 160) {     // never stall on a host that isn't reading
    Serial.printf("P,%lu,%04X,%lu,%.0f,%.1f,%lu\n", (unsigned long)millis(), id, seq, rssi, snr,
                  (unsigned long)lost);
    Serial.printf("{\"type\":\"lora_rx\",\"rssi\":%.0f,\"snr\":%.1f,\"len\":%u,\"data\":\"%s\"}\n", rssi, snr,
                  (unsigned)len, buf);
  }
}

// Left panel: big RSSI, segmented meter (y31-35), scrolling graph (y39-63).
// Right panel: SNR, sender id, sequence, lost, loss %, age.
static void drawListen() {
  uint32_t now = millis();
  char line[28];
  bool fresh = g_rxOk && (now - g_lastRxMs) < 250;
  bool stale = !g_rxOk || (now - g_lastRxMs) > 10000;

  oled.clearBuffer();
  snprintf(line, sizeof(line), "LISTEN %.1f SF%d BW%.0f", LORA_FREQ_MHZ, PROFILES_TBL[g_prof].sf,
           PROFILES_TBL[g_prof].bw);
  drawHeader(line, fresh);

  // big signal reading
  oled.setFont(u8g2_font_logisoso16_tf);
  if (g_rxOk) {
    snprintf(line, sizeof(line), "%d", (int)g_lastRssi);
    oled.drawStr(0, 28, line);
    int w = oled.getStrWidth(line);
    oled.setFont(u8g2_font_5x8_tr);
    oled.drawStr(w + 3, 28, "dBm");
  } else {
    oled.drawStr(0, 28, "--");
  }

  // segmented signal meter, 15 segments
  int segs = g_rxOk ? (int)(normL(g_lastRssi) * 15.0f + 0.5f) : 0;
  for (int i = 0; i < 15; i++) {
    int x = i * 5;
    if (i < segs) oled.drawBox(x, 31, 4, 5);
    else oled.drawHLine(x, 35, 4);
  }

  // RSSI history graph, newest on the right; ticks on top mark where packets were lost
  for (int x = 0; x < PANEL_W; x += 4) oled.drawPixel(x, 51);
  if (g_histCount > 0) {
    int px = -1, py = -1;
    for (int i = 0; i < g_histCount; i++) {
      int idx = (g_histHead - g_histCount + i + HIST) % HIST;
      int x = HIST - g_histCount + i;
      int y = 63 - (int)(normL(g_hist[idx]) * 23.0f + 0.5f);
      if (px >= 0) oled.drawLine(px, py, x, y);
      oled.drawPixel(x, y);
      if (g_histLost[idx]) oled.drawVLine(x, 39, 3);
      px = x;
      py = y;
    }
  }
  if (stale) {
    // idle radar sweep while there is nothing to show
    int sx = (int)((now / 15) % PANEL_W);
    oled.drawVLine(sx, 40, 23);
    for (int k = 1; k <= 3; k++) {
      int tx = sx - k * 3;
      if (tx >= 0) oled.drawPixel(tx, 51 + (k & 1) * 2);
    }
    if (!g_rxOk) {
      oled.setFont(u8g2_font_5x8_tr);
      oled.setDrawColor(0);
      oled.drawBox(14, 44, 47, 11);
      oled.setDrawColor(1);
      oled.drawStr(17, 53, "LISTENING");
    }
  }

  // right panel
  oled.setFont(u8g2_font_5x8_tr);
  if (g_rxOk) {
    uint32_t total = g_rxOk + g_rxLost;
    uint32_t age = (now - g_lastRxMs) / 1000;
    if (age > 999) age = 999;
    snprintf(line, sizeof(line), "SNR %.1f", g_lastSnr);
    rightLine(18, line);
    snprintf(line, sizeof(line), "ID %04X", (unsigned)g_lastId);
    rightLine(27, line);
    snprintf(line, sizeof(line), "SEQ %lu", (unsigned long)g_lastSeq);
    rightLine(36, line);
    snprintf(line, sizeof(line), "LOST %lu", (unsigned long)g_rxLost);
    rightLine(45, line);
    snprintf(line, sizeof(line), "LOSS %lu%%", total ? (unsigned long)(100UL * g_rxLost / total) : 0UL);
    rightLine(54, line);
    snprintf(line, sizeof(line), "AGE %lus", (unsigned long)age);
    rightLine(63, line);
  } else {
    rightLine(18, "SNR --");
    rightLine(27, "ID --");
    rightLine(36, "SEQ --");
    rightLine(45, "LOST --");
    rightLine(54, "LOSS --");
    rightLine(63, "AGE --");
  }
  present();
}

// ---------------------------------------------------------------------------
// BEACON
static void sendBeacon() {
  char msg[40];
  int n = snprintf(msg, sizeof(msg), "LRT,%04X,%lu,%lu", g_id, (unsigned long)g_txSeq,
                   (unsigned long)millis());
  const Profile &p = PROFILES_TBL[g_prof];

  uint32_t ts = millis();
  if (g_lastTxStart && ts > g_lastTxStart) {          // smoothed measured rate
    float r = 1000.0f / (float)(ts - g_lastTxStart);
    g_rateHz = g_rateHz > 0 ? g_rateHz * 0.8f + r * 0.2f : r;
  }
  g_lastTxStart = ts;

  femSetTx(true);
  uint32_t t0 = micros();
  g_lastTxState = radio.transmit((uint8_t *)msg, n);   // blocks for the airtime
  g_airUs = micros() - t0;
  femSetTx(false);
  g_lastTxMs = millis();
  scheduleFrom(ts, p.ms);                              // fixed rate, measured from the start
  ledPulse();

  // At high rates only log every 25th packet, and never stall on a host that isn't reading.
  if ((p.ms >= 200 || (g_txSeq % 25) == 0) && Serial.availableForWrite() >= 48) {
    Serial.printf("T,%lu,%lu\n", (unsigned long)g_lastTxMs, (unsigned long)g_txSeq);
  }
  if (g_lastTxState != RADIOLIB_ERR_NONE && Serial.availableForWrite() >= 48) {
    Serial.printf("E,%lu,tx failed %d\n", (unsigned long)g_lastTxMs, g_lastTxState);
  }
  g_txSeq++;
}

// Short press on LISTEN or BEACON: next speed profile. Both boards must match.
static void cycleProfile() {
  g_prof = (g_prof + 1) % PROFILE_N;
  applyProfile(g_prof);
  g_lastTxStart = 0;
  g_rateHz = 0;
  g_rxOk = g_rxLost = g_rxCrc = 0;                     // counters mean nothing across profiles
  g_haveSeq = false;
  g_histCount = 0;
  if (g_mode == MODE_LISTEN) radio.startReceive();
  if (g_mode == MODE_BEACON) scheduleFrom(millis(), 300);
  char b[24];
  snprintf(b, sizeof(b), "%s SF%d BW%.0f", PROFILES_TBL[g_prof].name, PROFILES_TBL[g_prof].sf,
           PROFILES_TBL[g_prof].bw);
  toast(b);
  Serial.printf("E,%lu,profile %s\n", (unsigned long)millis(), PROFILES_TBL[g_prof].name);
}

// Slow profiles: progress bar + countdown to the next packet (SENT! right after one).
// Fast profiles (interval < 500 ms): duty-cycle bar + measured rate in Hz.
// Ripples expand from the antenna. Right panel: profile, rate, packets sent, airtime, duty cycle.
static void drawBeacon() {
  uint32_t now = millis();
  const Profile &p = PROFILES_TBL[g_prof];
  bool fastMode = p.ms < 500;
  char line[28];
  bool justSent = g_lastTxMs && (now - g_lastTxMs) < 400;

  oled.clearBuffer();
  snprintf(line, sizeof(line), "BEACON %.1f SF%d BW%.0f", LORA_FREQ_MHZ, p.sf, p.bw);
  drawHeader(line, fastMode ? ((now / 100) & 1) : justSent);

  int32_t rem = (int32_t)(g_nextTxAt - now);
  if (rem < 0) rem = 0;
  float frac = fastMode ? clamp01((g_airUs / 1000.0f) / (float)p.ms)        // duty cycle
                        : clamp01(1.0f - (float)rem / (float)g_waitTotal);   // time to next
  oled.drawFrame(0, 11, PANEL_W, 5);
  oled.drawBox(1, 12, (int)(frac * (PANEL_W - 2)), 3);

  oled.setFont(u8g2_font_logisoso16_tf);
  if (fastMode) {
    snprintf(line, sizeof(line), "%.1f", g_rateHz);
    oled.drawStr(0, 34, line);
    int w = oled.getStrWidth(line);
    oled.setFont(u8g2_font_5x8_tr);
    oled.drawStr(w + 2, 34, "Hz");
    oled.drawStr(56, 25, "RATE");
  } else if (justSent) {
    oled.drawStr(0, 34, "SENT!");
  } else {
    snprintf(line, sizeof(line), "%.1f", rem / 1000.0f);
    oled.drawStr(0, 34, line);
    int w = oled.getStrWidth(line);
    oled.setFont(u8g2_font_5x8_tr);
    oled.drawStr(w + 2, 34, "s");
    oled.drawStr(56, 25, "NEXT");
  }

  // ripples: after each packet on slow profiles, continuous on fast ones
  if (fastMode || g_lastTxMs) {
    uint32_t e = fastMode ? (now % 1400) : (now - g_lastTxMs);
    oled.setClipWindow(0, 38, 76, 64);
    for (int k = 0; k < 3; k++) {
      int r = (int)(e / 20) - k * 14;
      if (r > 3) oled.drawCircle(37, 63, r, U8G2_DRAW_UPPER_RIGHT | U8G2_DRAW_UPPER_LEFT);
    }
    oled.setMaxClipWindow();
  }
  // antenna mast
  oled.drawVLine(37, 52, 12);
  oled.drawLine(33, 48, 37, 53);
  oled.drawLine(41, 48, 37, 53);

  // right panel
  oled.setFont(u8g2_font_5x8_tr);
  rightLine(18, p.name);
  snprintf(line, sizeof(line), "%.0f Hz", 1000.0f / (float)p.ms);
  rightLine(27, line);
  snprintf(line, sizeof(line), "TX %lu", (unsigned long)g_txSeq);
  rightLine(36, line);
  if (g_airUs) {
    snprintf(line, sizeof(line), "AIR %lums", (unsigned long)(g_airUs / 1000));
    rightLine(45, line);
    snprintf(line, sizeof(line), "DC %.0f%%", (g_airUs / 1000.0f) / (float)p.ms * 100.0f);
    rightLine(54, line);
  } else {
    rightLine(45, "AIR --");
    rightLine(54, "DC --");
  }
  const char *st = !g_lastTxMs ? "ARMING" : (g_lastTxState == RADIOLIB_ERR_NONE ? "TX OK" : "TX FAIL");
  rightLine(63, st);
  present();
}

// ---------------------------------------------------------------------------
static void hello() {
  Serial.printf("{\"spectra\":1,\"name\":\"Heltec V4 lora-lab\",\"board\":\"heltec_v4\",\"fw\":\"lora-lab 2.0\","
                "\"fem\":\"%s\",\"page\":\"%s\",\"gnss_baud\":%lu}\n",
                g_kct ? "KCT8103L" : "GC1109", MODE_NAMES[g_mode], (unsigned long)GNSS_BAUD_TBL[g_gnssBaud]);
}

static void nextMode() {
  Mode m = (Mode)((g_mode + 1) % MODE_COUNT);
  char buf[24];
  snprintf(buf, sizeof(buf), "PAGE: %s", MODE_NAMES[m]);
  toast(buf);
  enterMode(m);
}

static void nextRange() {
  g_sel = (g_sel + 1) % SCAN_RANGES;
  resetWaterfall();
  char buf[24];
  float a = rangeStart(g_sel);
  snprintf(buf, sizeof(buf), "%.0f-%.0f MHz", a, a + RANGE_MHZ);
  toast(buf);
}

void setup() {
  Serial.begin(115200);
#if ARDUINO_USB_CDC_ON_BOOT
  Serial.setTxTimeoutMs(0);      // don't stall when no one is listening
#endif
  delay(300);

  pinMode(PIN_BUTTON, INPUT_PULLUP);
  pinMode(PIN_LED, OUTPUT);
  pinMode(PIN_VEXT, OUTPUT);
  digitalWrite(PIN_VEXT, LOW);   // OLED power on (active low)
  pinMode(PIN_BAT_CTRL, OUTPUT);
  digitalWrite(PIN_BAT_CTRL, LOW);
  analogSetPinAttenuation(PIN_BAT, ADC_2_5db);   // the divided battery voltage stays under ~1 V
  pinMode(PIN_GNSS_EN, OUTPUT);
  digitalWrite(PIN_GNSS_EN, LOW);
  pinMode(PIN_GNSS_RST, OUTPUT);
  digitalWrite(PIN_GNSS_RST, HIGH);
  pinMode(PIN_GNSS_WAKE, OUTPUT);
  digitalWrite(PIN_GNSS_WAKE, HIGH);
  delay(100);

  g_id = (uint16_t)(ESP.getEfuseMac() & 0xFFFF);
  prefs.begin("loralab", false);
  g_swrBase = prefs.getFloat("swrbase", NAN);
#if REMEMBER_PAGE
  uint8_t saved = prefs.getUChar("page", DEFAULT_MODE);
  if (saved < MODE_COUNT && saved != MODE_BEACON) g_mode = (Mode)saved;
#endif

  oled.setBusClock(400000);
  oled.begin();
  oled.clearBuffer();
  oled.setFont(u8g2_font_6x10_tr);
  oled.drawStr(0, 12, "lora-lab 2.0");
  oled.drawStr(0, 26, "starting radio...");
  oled.sendBuffer();

  gnssBegin();
  femInit();
  if (!radioInit()) {
    oled.clearBuffer();
    oled.drawStr(0, 12, "RADIO INIT FAILED");
    oled.drawStr(0, 26, "check pins / board");
    oled.drawStr(0, 40, "see serial log");
    oled.sendBuffer();
    while (true) {
      pumpGnss();
      delay(5);
    }
  }
  radio.setFrequency(mhz(915.0f));         // image calibration for the whole 902-928 MHz band
  readBattery();
  Serial.printf("E,%lu,boot id %04X fem %s\n", (unsigned long)millis(), g_id, g_kct ? "KCT8103L" : "GC1109");
  hello();
  g_lastHello = millis();
  enterMode(g_mode);
}

void loop() {
  if (g_ledOffAt && (int32_t)(millis() - g_ledOffAt) >= 0) {
    digitalWrite(PIN_LED, LOW);
    g_ledOffAt = 0;
  }
  pumpGnss();
  serviceBattery();
  if (millis() - g_lastHello > 30000) {
    hello();
    g_lastHello = millis();
  }

  BtnEvt e = takeButton();
  if (e == BTN_LONG) {
    nextMode();
  } else if (e == BTN_SHORT) {
    switch (g_mode) {
      case MODE_SCAN: nextRange(); break;
      case MODE_SWR: swrSaveBaseline(); break;
      case MODE_LISTEN:
      case MODE_BEACON: cycleProfile(); break;
      default: toast("HOLD PRG: NEXT PAGE"); break;
    }
  }

  switch (g_mode) {
    case MODE_SCAN: {
      scanRange(g_sel, true);
      // refresh one other range every second frame, so the map stays alive
      if ((g_frame++ & 1) == 0 && SCAN_RANGES > 1) {
        static int bg = 0;
        do { bg = (bg + 1) % SCAN_RANGES; } while (bg == g_sel);
        scanRange(bg, false);
      }
      drawScan();
      break;
    }

    case MODE_GPS:
      backgroundSweep();
      drawGps();
      break;

    case MODE_SKY:
      backgroundSweep();
      drawSky();
      break;

    case MODE_POWER:
      backgroundSweep();
      drawPower();
      break;

    case MODE_SWR: {
      // the reference range every frame, one other range every second frame
      scanRange(SWR_REF_RANGE, false);
      if ((g_frame++ & 1) == 0) {
        static int bg = 0;
        do { bg = (bg + 1) % SCAN_RANGES; } while (bg == SWR_REF_RANGE);
        scanRange(bg, false);
      }
      swrReport();
      drawSwr();
      break;
    }

    case MODE_LISTEN: {
      static uint32_t lastDraw = 0;
      // Read packets first and redraw at most every 80 ms. A redraw takes about 25 ms, which
      // is shorter than the 40 ms packet period of the fastest profile, so none are missed.
      if (g_rxFlag) {
        g_rxFlag = false;
        handlePacket();
      }
      if (millis() - lastDraw > 80) {
        drawListen();
        lastDraw = millis();
      }
      break;
    }

    case MODE_BEACON: {
      static uint32_t lastDraw = 0;
      if ((int32_t)(millis() - g_nextTxAt) >= 0) {
        sendBeacon();
      }
      uint32_t every = PROFILES_TBL[g_prof].ms < 100 ? 120 : 40;
      if (millis() - lastDraw >= every) {
        drawBeacon();
        lastDraw = millis();
      }
      break;
    }

    default:
      break;
  }
}
