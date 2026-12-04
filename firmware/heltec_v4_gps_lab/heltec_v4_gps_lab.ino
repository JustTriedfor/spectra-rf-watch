// gps-lab for the Heltec WiFi LoRa 32 V4: a receive-only GNSS firmware.
//
// Nothing in this firmware can transmit on the LoRa radio. The radio library isn't compiled
// in. At boot the SX1262 gets exactly one command, "go to sleep" (opcode 0x84), and the RF
// front end (the external PA/LNA) has its power supply switched off and stays off. Wi-Fi and
// Bluetooth are never started. It is safe to run with no LoRa antenna, or one you're unsure
// of: with nothing transmitted, there is no reflected power to hurt the board.
//
// Long-press PRG for the next page; a short press does the page's own action.
//
//   GPS      position, altitude, speed, course, UTC time. Short press = coordinate format
//            (degrees / degrees-minutes-seconds / Maidenhead grid locator).
//   SKY      satellites on a sky plot, signal bars, fix type, DOP and antenna state.
//   TRACK    breadcrumb map of where you've been, north up, with scale bar.
//            Short press = zoom (fit all / 25 m / 100 m / 500 m / 2 km / 10 km).
//   HOME     arrow, distance, bearing, height difference and ETA to a saved spot.
//            Short press = save this spot (press twice to replace an existing one).
//   TRIP     speed, distance, max and moving average, moving time, climb and descent,
//            altitude graph. Short press twice = reset the trip and the track.
//   ACCURACY scatter plot of fixes while standing still, CEP 50% / 95%, 2DRMS, vertical
//            spread, time to first fix. Short press = start over.
//   SUN      the sun's height over the local day, sunrise, sunset, solar noon, day length,
//            and where the sun is now.
//   POWER    battery voltage, charge estimate, trend and a voltage graph.
//
// Serial (115200, USB) lines:
//   $GN...                     NMEA from the GNSS module, forwarded as is
//   {"type":"trip",...}        trip statistics, every 5 s
//   {"type":"nav",...}         distance and bearing to HOME, every 5 s when set
//   {"type":"fix_quality",...} accuracy statistics, every 5 s once there are enough fixes
//   {"type":"power",...}       battery, every 5 s
//   {"spectra":1,...}          hello, every 30 s
//   E,ms,text                  info and errors
//
// Build: board "Heltec WiFi LoRa 32(V4)", USB CDC On Boot enabled, library U8g2.

#include <Arduino.h>
#include <SPI.h>
#include <U8g2lib.h>
#include <Preferences.h>
#include <math.h>
#include "config.h"
#include "types.h"

// ---- pins (Meshtastic variants/esp32s3/heltec_v4 + the ESP32 core's V4 variant) ----
static const int PIN_LORA_CS = 8, PIN_LORA_SCK = 9, PIN_LORA_MOSI = 10, PIN_LORA_MISO = 11;
static const int PIN_LORA_RST = 12, PIN_LORA_BUSY = 13;
static const int PIN_OLED_SDA = 17, PIN_OLED_SCL = 18, PIN_OLED_RST = 21;
static const int PIN_VEXT = 36;        // active LOW: OLED power
static const int PIN_LED = 35;
static const int PIN_BUTTON = 0;       // PRG
static const int PIN_BAT = 1;          // battery divider
static const int PIN_BAT_CTRL = 37;    // HIGH = divider on
static const int PIN_FEM_POWER = 7;    // RF front-end supply: kept LOW (off)
static const int PIN_FEM_CSD = 2;      // RF front-end enable: kept LOW (off)
static const int PIN_GNSS_RX = 39;     // data from the module into the ESP32
static const int PIN_GNSS_TX = 38;     // data from the ESP32 to the module
static const int PIN_GNSS_EN = 34;     // active LOW
static const int PIN_GNSS_RST = 42;    // LOW for >100 ms resets
static const int PIN_GNSS_WAKE = 40;   // HIGH = keep awake

U8G2_SSD1306_128X64_NONAME_F_HW_I2C oled(U8G2_R0, PIN_OLED_RST, PIN_OLED_SCL, PIN_OLED_SDA);
HardwareSerial GNSS(1);
Preferences prefs;

static const char *MODE_NAMES[MODE_COUNT] = {"GPS", "SKY", "TRACK", "HOME", "TRIP", "ACCURACY", "SUN", "POWER"};
static Mode g_mode = (Mode)DEFAULT_MODE;
static uint32_t g_lastHello = 0;
static bool g_loraAsleep = false;          // the SX1262 confirmed it went to sleep

// Shared layout: left panel x 0..74, divider x 76, right panel x 79..127.
static const int PANEL_W = 75;
static const int RIGHT_X = 79;

// ---------------------------------------------------------------------------
// LoRa radio: put it to sleep and leave it there.
//
// After a reset the SX1262 sits in standby and never transmits on its own; it only does so
// when told to. This sends it to sleep (lowest current), confirmed by its BUSY line, which
// stays high while it sleeps. The chip select line is then held high for good, because a
// falling edge on it is what wakes the chip.
static bool loraSleep() {
  pinMode(PIN_LORA_CS, OUTPUT);
  digitalWrite(PIN_LORA_CS, HIGH);
  pinMode(PIN_LORA_BUSY, INPUT);
  pinMode(PIN_LORA_RST, OUTPUT);
  digitalWrite(PIN_LORA_RST, LOW);
  delay(2);
  digitalWrite(PIN_LORA_RST, HIGH);
  uint32_t t0 = millis();
  while (digitalRead(PIN_LORA_BUSY) == HIGH && millis() - t0 < 100) delay(1);
  if (digitalRead(PIN_LORA_BUSY) == HIGH) return false;   // never came out of reset
  SPI.begin(PIN_LORA_SCK, PIN_LORA_MISO, PIN_LORA_MOSI);
  SPI.beginTransaction(SPISettings(2000000, MSBFIRST, SPI_MODE0));
  digitalWrite(PIN_LORA_CS, LOW);
  SPI.transfer(0x84);                      // SetSleep
  SPI.transfer(0x00);                      // cold start, nothing kept
  digitalWrite(PIN_LORA_CS, HIGH);
  SPI.endTransaction();
  delay(2);
  return digitalRead(PIN_LORA_BUSY) == HIGH;
}

// RF front end (GC1109 on V4.2, KCT8103L on V4.3): supply off, enable off.
static void femOff() {
  pinMode(PIN_FEM_POWER, OUTPUT);
  digitalWrite(PIN_FEM_POWER, LOW);
  pinMode(PIN_FEM_CSD, OUTPUT);
  digitalWrite(PIN_FEM_CSD, LOW);
}

// ---------------------------------------------------------------------------
// button: short press and long press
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

static void toastFor(const char *s, uint32_t ms) {
  strncpy(g_toast, s, sizeof(g_toast) - 1);
  g_toast[sizeof(g_toast) - 1] = 0;
  g_toastUntil = millis() + ms;
}

static void toast(const char *s) { toastFor(s, 900); }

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

// Actions that erase something need a second short press within CONFIRM_MS.
static Mode g_armMode = MODE_COUNT;
static uint32_t g_armAt = 0;

static bool confirmed(const char *ask) {
  uint32_t now = millis();
  if (g_armMode == g_mode && now - g_armAt < CONFIRM_MS) {
    g_armMode = MODE_COUNT;
    return true;
  }
  g_armMode = g_mode;
  g_armAt = now;
  toastFor(ask, CONFIRM_MS);
  return false;
}

// ---------------------------------------------------------------------------
// GNSS: forward NMEA to USB untouched, and parse what the pages show.
static const uint32_t GNSS_BAUD_TBL[] = GNSS_BAUDS;
static const int GNSS_BAUD_N = sizeof(GNSS_BAUD_TBL) / sizeof(GNSS_BAUD_TBL[0]);
static int g_gnssBaud = 0;
static char g_nmea[164];
static size_t g_nmeaLen = 0;
static uint32_t g_nmeaLastOk = 0, g_gnssBaudSince = 0, g_gnssWarnAt = 0;
static bool g_newFix = false;              // a GGA with a position arrived

struct Gnss {
  int fix = 0;              // GGA quality: 0 none, 1 GPS, 2 DGPS, ...
  int fixType = 1;          // GSA: 1 none, 2 2D, 3 3D
  int used = 0;             // satellites used (GGA)
  double lat = 0, lon = 0;  // last position (kept when the fix is lost)
  bool posKnown = false;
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
      g_gps.posKnown = true;
      g_newFix = true;
    }
  } else if (!strcmp(type, "RMC") && n >= 10) {
    if (*f[2] == 'A') {
      if (*f[7]) g_gps.kmh = atof(f[7]) * 1.852f;
      g_gps.course = *f[8] ? atof(f[8]) : -1;
    } else {
      g_gps.kmh = 0;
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

// Forward complete NMEA lines and parse them.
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
static bool fixOk() { return g_gps.fix > 0 && millis() - g_gps.lastFixMs < 5000; }
static bool moving() { return fixOk() && g_gps.kmh >= TRIP_MOVING_KMH; }

// ---------------------------------------------------------------------------
// geometry
static double distM(double la1, double lo1, double la2, double lo2) {
  double p1 = la1 * DEG_TO_RAD, p2 = la2 * DEG_TO_RAD;
  double dp = p2 - p1, dl = (lo2 - lo1) * DEG_TO_RAD;
  double a = sin(dp / 2) * sin(dp / 2) + cos(p1) * cos(p2) * sin(dl / 2) * sin(dl / 2);
  return 2 * 6371000.0 * atan2(sqrt(a), sqrt(1 - a));
}

static double bearingDeg(double la1, double lo1, double la2, double lo2) {
  double p1 = la1 * DEG_TO_RAD, p2 = la2 * DEG_TO_RAD, dl = (lo2 - lo1) * DEG_TO_RAD;
  double y = sin(dl) * cos(p2);
  double x = cos(p1) * sin(p2) - sin(p1) * cos(p2) * cos(dl);
  return fmod(atan2(y, x) * RAD_TO_DEG + 360.0, 360.0);
}

static const char *cardinal(float deg) {
  static const char *C[16] = {"N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
                              "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"};
  return C[((int)((deg + 11.25f) / 22.5f)) & 15];
}

// "340m", "1.23km", "12.3km", "123km"
static void fmtDist(char *out, size_t n, float m) {
  if (m < 1000) snprintf(out, n, "%dm", (int)lroundf(m));
  else if (m < 10000) snprintf(out, n, "%.2fkm", m / 1000);
  else if (m < 100000) snprintf(out, n, "%.1fkm", m / 1000);
  else snprintf(out, n, "%dkm", (int)lroundf(m / 1000));
}

// Local flat projection around an origin, in metres (x east, y north).
static double g_orgLat = 0, g_orgLon = 0, g_orgCos = 1;
static bool g_orgSet = false;

static void toXY(double lat, double lon, float &x, float &y) {
  x = (float)((lon - g_orgLon) * g_orgCos * 111320.0);
  y = (float)((lat - g_orgLat) * 110540.0);
}

// ---------------------------------------------------------------------------
// TRACK state: breadcrumbs, thinned out when memory fills
struct Pt { float x, y; };
static Pt g_trk[TRACK_POINTS];
static int g_trkN = 0;
static float g_trkStep = TRACK_MIN_STEP_M;
static const int ZOOM_TBL[] = TRACK_ZOOMS;
static const int ZOOM_N = sizeof(ZOOM_TBL) / sizeof(ZOOM_TBL[0]);
static int g_zoom = 0;

static void trackAdd() {
  if (!g_orgSet) {
    g_orgLat = g_gps.lat;
    g_orgLon = g_gps.lon;
    g_orgCos = cos(g_orgLat * DEG_TO_RAD);
    g_orgSet = true;
  }
  float x, y;
  toXY(g_gps.lat, g_gps.lon, x, y);
  if (g_trkN) {
    float dx = x - g_trk[g_trkN - 1].x, dy = y - g_trk[g_trkN - 1].y;
    if (dx * dx + dy * dy < g_trkStep * g_trkStep) return;
  }
  if (g_trkN == TRACK_POINTS) {              // full: keep every other point, double the spacing
    int j = 0;
    for (int i = 0; i < g_trkN; i += 2) g_trk[j++] = g_trk[i];
    g_trkN = j;
    g_trkStep *= 2;
  }
  g_trk[g_trkN].x = x;
  g_trk[g_trkN].y = y;
  g_trkN++;
}

// ---------------------------------------------------------------------------
// TRIP state
struct Trip {
  bool anchor = false;       // last point distance was counted from
  double aLat = 0, aLon = 0;
  float dist = 0;            // metres
  float maxKmh = 0;
  uint32_t movingMs = 0;
  uint32_t lastMs = 0;
  bool altSet = false;
  float altAnchor = 0, gain = 0, loss = 0;
} g_trip;

static float g_altHist[PANEL_W];
static int g_altHead = 0, g_altCount = 0;
static uint32_t g_altHistAt = 0;

static void tripAdd(uint32_t now) {
  if (g_trip.lastMs && g_gps.kmh >= TRIP_MOVING_KMH) {
    uint32_t dt = now - g_trip.lastMs;
    if (dt < 5000) g_trip.movingMs += dt;
  }
  g_trip.lastMs = now;
  if (!g_trip.anchor) {
    g_trip.anchor = true;
    g_trip.aLat = g_gps.lat;
    g_trip.aLon = g_gps.lon;
  } else {
    double d = distM(g_trip.aLat, g_trip.aLon, g_gps.lat, g_gps.lon);
    // count a step once it's clearly not jitter: moving, or a jump too big to be noise
    if (d >= TRIP_STEP_M && (g_gps.kmh >= TRIP_MOVING_KMH || d >= 4 * TRIP_STEP_M)) {
      g_trip.dist += (float)d;
      g_trip.aLat = g_gps.lat;
      g_trip.aLon = g_gps.lon;
    }
  }
  if (g_gps.hdop < 2.5f && g_gps.kmh > g_trip.maxKmh) g_trip.maxKmh = g_gps.kmh;
  if (g_gps.fixType >= 3) {
    if (!g_trip.altSet) {
      g_trip.altSet = true;
      g_trip.altAnchor = g_gps.alt;
    } else {
      float dh = g_gps.alt - g_trip.altAnchor;
      if (dh >= TRIP_ALT_STEP_M) { g_trip.gain += dh; g_trip.altAnchor = g_gps.alt; }
      else if (dh <= -TRIP_ALT_STEP_M) { g_trip.loss -= dh; g_trip.altAnchor = g_gps.alt; }
    }
  }
}

static void tripReset() {
  g_trip = Trip();
  g_trkN = 0;
  g_trkStep = TRACK_MIN_STEP_M;
  g_orgSet = false;
  g_altCount = 0;
  g_altHead = 0;
}

// ---------------------------------------------------------------------------
// HOME state
static bool g_homeSet = false;
static double g_homeLat = 0, g_homeLon = 0;
static float g_homeAlt = 0;

// ---------------------------------------------------------------------------
// ACCURACY state: fixes taken while standing still
static double g_accLat[ACC_SAMPLES], g_accLon[ACC_SAMPLES];
static float g_accAlt[ACC_SAMPLES];
static float g_accX[ACC_SAMPLES], g_accY[ACC_SAMPLES];   // offsets from the mean, metres
static int g_accN = 0, g_accHead = 0;
static float g_cep50 = 0, g_cep95 = 0, g_drms2 = 0, g_vsd = 0;
static uint32_t g_ttffMs = 0;              // time to first fix since boot

static void accReset() {
  g_accN = 0;
  g_accHead = 0;
}

static void accStats() {
  double mLat = 0, mLon = 0;
  float mAlt = 0;
  for (int i = 0; i < g_accN; i++) { mLat += g_accLat[i]; mLon += g_accLon[i]; mAlt += g_accAlt[i]; }
  mLat /= g_accN;
  mLon /= g_accN;
  mAlt /= g_accN;
  double k = cos(mLat * DEG_TO_RAD) * 111320.0;
  float r[ACC_SAMPLES];
  float sumR2 = 0, sumV2 = 0;
  for (int i = 0; i < g_accN; i++) {
    g_accX[i] = (float)((g_accLon[i] - mLon) * k);
    g_accY[i] = (float)((g_accLat[i] - mLat) * 110540.0);
    float rr = g_accX[i] * g_accX[i] + g_accY[i] * g_accY[i];
    sumR2 += rr;
    r[i] = sqrtf(rr);
    float dv = g_accAlt[i] - mAlt;
    sumV2 += dv * dv;
  }
  for (int a = 1; a < g_accN; a++) {          // insertion sort of the radii
    float v = r[a];
    int b = a - 1;
    while (b >= 0 && r[b] > v) { r[b + 1] = r[b]; b--; }
    r[b + 1] = v;
  }
  g_cep50 = r[g_accN / 2];
  int i95 = (int)ceilf(g_accN * 0.95f) - 1;
  g_cep95 = r[constrain(i95, 0, g_accN - 1)];
  g_drms2 = 2 * sqrtf(sumR2 / g_accN);
  g_vsd = g_accN > 1 ? sqrtf(sumV2 / (g_accN - 1)) : 0;
}

static void accAdd() {
  if (g_gps.kmh > ACC_STILL_KMH) return;
  if (g_accN >= 5) {                         // moved somewhere else: start over
    double cLat = 0, cLon = 0;
    for (int i = 0; i < g_accN; i++) { cLat += g_accLat[i]; cLon += g_accLon[i]; }
    if (distM(cLat / g_accN, cLon / g_accN, g_gps.lat, g_gps.lon) > ACC_RESET_M) accReset();
  }
  g_accLat[g_accHead] = g_gps.lat;
  g_accLon[g_accHead] = g_gps.lon;
  g_accAlt[g_accHead] = g_gps.alt;
  g_accHead = (g_accHead + 1) % ACC_SAMPLES;
  if (g_accN < ACC_SAMPLES) g_accN++;
  accStats();
}

// Called once for each new position fix.
static void onFix() {
  uint32_t now = millis();
  if (!g_ttffMs) {
    g_ttffMs = now;
    Serial.printf("E,%lu,first fix after %lu s\n", (unsigned long)now, (unsigned long)(now / 1000));
  }
  if (g_gps.hdop > FIX_MAX_HDOP) return;
  trackAdd();
  tripAdd(now);
  accAdd();
}

// ---------------------------------------------------------------------------
// SUN: NOAA's approximate solar position equations. Times in minutes after midnight UTC.
static void solarParams(int doy, float utcMin, float &eqt, float &decl) {
  float g = 2 * PI / 365.0f * (doy - 1 + (utcMin / 60.0f - 12) / 24.0f);
  eqt = 229.18f * (0.000075f + 0.001868f * cosf(g) - 0.032077f * sinf(g) - 0.014615f * cosf(2 * g) -
                   0.040849f * sinf(2 * g));
  decl = 0.006918f - 0.399912f * cosf(g) + 0.070257f * sinf(g) - 0.006758f * cosf(2 * g) +
         0.000907f * sinf(2 * g) - 0.002697f * cosf(3 * g) + 0.00148f * sinf(3 * g);
}

// Sun elevation in degrees; azimuth (degrees from north, clockwise) into *az if given.
static float sunElev(double lat, double lon, int doy, float utcMin, float *az) {
  float eqt, decl;
  solarParams(doy, utcMin, eqt, decl);
  float tst = utcMin + eqt + 4 * (float)lon;      // true solar time
  float ha = (tst / 4 - 180) * DEG_TO_RAD;
  float la = (float)(lat * DEG_TO_RAD);
  float cz = sinf(la) * sinf(decl) + cosf(la) * cosf(decl) * cosf(ha);
  cz = constrain(cz, -1.0f, 1.0f);
  if (az) {
    float a = atan2f(sinf(ha), cosf(ha) * sinf(la) - tanf(decl) * cosf(la)) * RAD_TO_DEG + 180;
    *az = fmodf(a + 360, 360);
  }
  return 90 - acosf(cz) * RAD_TO_DEG;
}

static SunDay sunDay(double lat, double lon, int doy) {
  SunDay d = {false, false, 0, 0, 0};
  float eqt, decl;
  solarParams(doy, 720 - 4 * (float)lon, eqt, decl);
  float la = (float)(lat * DEG_TO_RAD);
  float hz = cosf(90.833f * DEG_TO_RAD) / (cosf(la) * cosf(decl)) - tanf(la) * tanf(decl);
  d.noon = 720 - 4 * (float)lon - eqt;
  if (hz > 1) { d.polarNight = true; return d; }
  if (hz < -1) { d.polarDay = true; return d; }
  float ha0 = acosf(hz) * RAD_TO_DEG;
  d.rise = 720 - 4 * ((float)lon + ha0) - eqt;
  d.set = 720 - 4 * ((float)lon - ha0) - eqt;
  return d;
}

static int dayOfYear(int dd, int mo, int yy) {
  static const int CUM[12] = {0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334};
  int y = 2000 + yy;
  bool leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
  return CUM[constrain(mo, 1, 12) - 1] + dd + (leap && mo > 2 ? 1 : 0);
}

static int tzMinutes(double lon) {
#if LOCAL_UTC_OFFSET_MIN == 9999
  return (int)lround(lon / 15.0) * 60;
#else
  return LOCAL_UTC_OFFSET_MIN;
#endif
}

static int wrapDay(float m) {
  int x = (int)lroundf(m) % 1440;
  return x < 0 ? x + 1440 : x;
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
// web dashboard JSON
static void report() {
  static uint32_t at = 0;
  uint32_t now = millis();
  if (now - at < 5000 || Serial.availableForWrite() < 400) return;
  at = now;
  if (g_trip.anchor) {
    float avg = g_trip.movingMs > 10000 ? g_trip.dist / 1000.0f / (g_trip.movingMs / 3600000.0f) : 0;
    Serial.printf("{\"type\":\"trip\",\"dist_km\":%.3f,\"speed_kmh\":%.1f,\"max_kmh\":%.1f,\"avg_kmh\":%.1f,"
                  "\"moving_min\":%.1f,\"gain_m\":%.0f,\"loss_m\":%.0f}\n",
                  g_trip.dist / 1000.0f, fixOk() ? g_gps.kmh : 0.0f, g_trip.maxKmh, avg,
                  g_trip.movingMs / 60000.0f, g_trip.gain, g_trip.loss);
  }
  if (g_homeSet && fixOk()) {
    double d = distM(g_gps.lat, g_gps.lon, g_homeLat, g_homeLon);
    double b = bearingDeg(g_gps.lat, g_gps.lon, g_homeLat, g_homeLon);
    Serial.printf("{\"type\":\"nav\",\"dist_m\":%.1f,\"bearing\":%.0f,\"dalt_m\":%.0f", d, b, g_homeAlt - g_gps.alt);
    if (moving()) Serial.printf(",\"eta_min\":%.1f,\"rel_bearing\":%.0f", d / 1000.0 / g_gps.kmh * 60.0,
                                fmod(b - g_gps.course + 360.0, 360.0));
    Serial.print("}\n");
  }
  if (g_accN >= 5) {
    Serial.printf("{\"type\":\"fix_quality\",\"cep50_m\":%.2f,\"cep95_m\":%.2f,\"drms2_m\":%.2f,\"vsd_m\":%.2f,"
                  "\"n\":%d,\"hdop\":%.1f",
                  g_cep50, g_cep95, g_drms2, g_vsd, g_accN, g_gps.hdop);
    if (g_ttffMs) Serial.printf(",\"ttff_s\":%lu", (unsigned long)(g_ttffMs / 1000));
    Serial.print("}\n");
  }
}

// ---------------------------------------------------------------------------
// shared drawing helpers
static void drawHeader(const char *title, bool active) {
  oled.setFont(u8g2_font_5x8_tr);
  oled.drawStr(0, 7, title);
  if (active) oled.drawDisc(121, 4, 3);
  else oled.drawCircle(121, 4, 3);
  oled.drawHLine(0, 9, 128);
  oled.drawVLine(76, 10, 54);
}

static void rightLine(int y, const char *s) { oled.drawStr(RIGHT_X, y, s); }

static void gnssReason(char *out, size_t n) {
  if (!gnssAlive()) snprintf(out, n, "NO GNSS DATA");
  else if (g_gps.antenna == 'O') snprintf(out, n, "ANTENNA OPEN");
  else if (g_gps.antenna == 'S') snprintf(out, n, "ANTENNA SHORT");
  else snprintf(out, n, "SEARCHING %d SAT", satsInView());
}

// Left-panel message for pages that need a fix.
static void drawNoFix(const char *what) {
  char line[28];
  oled.setFont(u8g2_font_6x10_tr);
  oled.drawStr(0, 22, "NO FIX YET");
  oled.setFont(u8g2_font_5x8_tr);
  gnssReason(line, sizeof(line));
  oled.drawStr(0, 34, line);
  if (g_gps.antenna == 'O') oled.drawStr(0, 43, "check GNSS antenna");
  else oled.drawStr(0, 43, "needs open sky");
  oled.drawStr(0, 56, what);
}

// Map area of the TRACK page: x 0..74, y 11..63. Lines are clipped to it (Liang-Barsky),
// because U8g2 coordinates wrap around instead of going negative.
static const float MAP_X0 = 0, MAP_X1 = 74, MAP_Y0 = 11, MAP_Y1 = 63;

static void mapLine(float x0, float y0, float x1, float y1) {
  float dx = x1 - x0, dy = y1 - y0, t0 = 0, t1 = 1;
  float p[4] = {-dx, dx, -dy, dy};
  float q[4] = {x0 - MAP_X0, MAP_X1 - x0, y0 - MAP_Y0, MAP_Y1 - y0};
  for (int i = 0; i < 4; i++) {
    if (p[i] == 0) {
      if (q[i] < 0) return;
    } else {
      float r = q[i] / p[i];
      if (p[i] < 0) { if (r > t1) return; if (r > t0) t0 = r; }
      else { if (r < t0) return; if (r < t1) t1 = r; }
    }
  }
  oled.drawLine(lroundf(x0 + t0 * dx), lroundf(y0 + t0 * dy), lroundf(x0 + t1 * dx), lroundf(y0 + t1 * dy));
}

static bool inMap(float x, float y, float m) {
  return x >= MAP_X0 + m && x <= MAP_X1 - m && y >= MAP_Y0 + m && y <= MAP_Y1 - m;
}

// Filled arrow from the centre outwards, pointing at deg (0 = up).
static void drawArrow(int cx, int cy, int r, float deg) {
  float dx = sinf(deg * DEG_TO_RAD), dy = -cosf(deg * DEG_TO_RAD);
  float tx = cx + dx * (r - 2), ty = cy + dy * (r - 2);
  float hx = cx + dx * (r - 11), hy = cy + dy * (r - 11);
  float bx = cx - dx * (r - 6), by = cy - dy * (r - 6);
  oled.drawTriangle(lroundf(tx), lroundf(ty), lroundf(hx - dy * 6), lroundf(hy + dx * 6),
                    lroundf(hx + dy * 6), lroundf(hy - dx * 6));
  for (int o = -1; o <= 1; o++)
    oled.drawLine(lroundf(bx - dy * o), lroundf(by + dx * o), lroundf(hx - dy * o), lroundf(hy + dx * o));
}

// Small arrow head marking the current position and direction of travel.
static void drawMarker(float x, float y, float deg) {
  float dx = sinf(deg * DEG_TO_RAD), dy = -cosf(deg * DEG_TO_RAD);
  oled.drawTriangle(lroundf(x + dx * 5), lroundf(y + dy * 5), lroundf(x - dx * 3 - dy * 3),
                    lroundf(y - dy * 3 + dx * 3), lroundf(x - dx * 3 + dy * 3), lroundf(y - dy * 3 - dx * 3));
}

// ---------------------------------------------------------------------------
// GPS: position and motion. Left = values, right = UTC, compass with course.
static uint8_t g_coordFmt = 0;             // 0 degrees, 1 deg-min-sec, 2 Maidenhead
static const char *FMT_NAMES[3] = {"DEGREES", "DEG MIN SEC", "GRID LOCATOR"};

static void fmtDms(char *out, size_t n, double v, bool isLat) {
  char h = isLat ? (v >= 0 ? 'N' : 'S') : (v >= 0 ? 'E' : 'W');
  v = fabs(v);
  int d = (int)v;
  double mf = (v - d) * 60;
  int m = (int)mf;
  float s = (float)((mf - m) * 60);
  if (s >= 59.95f) { s = 0; m++; }
  if (m >= 60) { m = 0; d++; }
  snprintf(out, n, isLat ? "%c %02d %02d'%04.1f\"" : "%c%03d %02d'%04.1f\"", h, d, m, s);
}

// 8-character Maidenhead locator, e.g. OI33jt45
static void maidenhead(char *out, double lat, double lon) {
  double x = lon + 180, y = lat + 90;
  out[0] = 'A' + (int)(x / 20);
  out[1] = 'A' + (int)(y / 10);
  x = fmod(x, 20);
  y = fmod(y, 10);
  out[2] = '0' + (int)(x / 2);
  out[3] = '0' + (int)y;
  x = fmod(x, 2) * 12;
  y = fmod(y, 1) * 24;
  out[4] = 'a' + (int)x;
  out[5] = 'a' + (int)y;
  out[6] = '0' + (int)(fmod(x, 1) * 10);
  out[7] = '0' + (int)(fmod(y, 1) * 10);
  out[8] = 0;
}

static void drawCompass(int cx, int cy, int r, float course, bool isMoving) {
  oled.drawCircle(cx, cy, r);
  for (int a = 0; a < 360; a += 45) {
    float t = a * DEG_TO_RAD;
    int len = (a % 90) ? 1 : 3;
    oled.drawLine(cx + sinf(t) * (r - len), cy - cosf(t) * (r - len), cx + sinf(t) * r, cy - cosf(t) * r);
  }
  oled.setFont(u8g2_font_4x6_tr);
  oled.drawStr(cx - 1, cy - r - 1, "N");
  if (isMoving && course >= 0) {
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
  bool fix = fixOk();
  oled.clearBuffer();
  const char *ft = !fix ? "NO FIX" : (g_gps.fixType >= 3 ? "3D FIX" : "2D FIX");
  snprintf(line, sizeof(line), "GPS  %s", ft);
  drawHeader(line, gnssAlive() && (now / 500) % 2);

  oled.setFont(u8g2_font_5x8_tr);
  if (fix) {
    if (g_coordFmt == 0) {
      snprintf(line, sizeof(line), "LAT %10.5f", g_gps.lat);
      oled.drawStr(0, 18, line);
      snprintf(line, sizeof(line), "LON %10.5f", g_gps.lon);
      oled.drawStr(0, 27, line);
    } else if (g_coordFmt == 1) {
      fmtDms(line, sizeof(line), g_gps.lat, true);
      oled.drawStr(0, 18, line);
      fmtDms(line, sizeof(line), g_gps.lon, false);
      oled.drawStr(0, 27, line);
    } else {
      char loc[10];
      maidenhead(loc, g_gps.lat, g_gps.lon);
      snprintf(line, sizeof(line), "GRID %s", loc);
      oled.drawStr(0, 18, line);
      oled.drawStr(0, 27, "(Maidenhead)");
    }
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
  bool mv = moving();
  drawCompass(102, 46, 13, g_gps.course, mv);
  oled.setFont(u8g2_font_5x8_tr);
  if (mv) {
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
    if (s.snr > 0) {
      Bar b = {s.snr, used};
      if (nb < 9) bars[nb++] = b;
      else {
        int k = 0;
        for (int j = 1; j < nb; j++) if (bars[j].snr < bars[k].snr) k = j;
        if (b.snr > bars[k].snr) bars[k] = b;
      }
    }
  }

  oled.setFont(u8g2_font_5x8_tr);
  bool fix = fixOk();
  snprintf(line, sizeof(line), "FIX %s", !fix ? "NONE" : (g_gps.fixType >= 3 ? "3D" : "2D"));
  rightLine(18, line);
  if (g_gps.pdop < 50) snprintf(line, sizeof(line), "PDOP %.1f", g_gps.pdop);
  else snprintf(line, sizeof(line), "PDOP --");
  rightLine(27, line);
  const char *ant = g_gps.antenna == 'O' ? "OPEN" : g_gps.antenna == 'S' ? "SHORT" : g_gps.antenna == 'K' ? "OK" : "?";
  snprintf(line, sizeof(line), "ANT %s", gnssAlive() ? ant : "--");
  rightLine(36, line);
  for (int a = 1; a < nb; a++) {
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
// TRACK: breadcrumb map, north up. Left = map, right = zoom and distances.
static void drawTrack() {
  char line[28], d[12];
  uint32_t now = millis();
  bool fix = fixOk();
  bool mv = moving();
  oled.clearBuffer();
  snprintf(line, sizeof(line), "TRACK  %s", !fix ? "NO FIX" : mv ? "MOVING" : "STILL");
  drawHeader(line, fix && (now / 500) % 2);

  if (!g_orgSet) {
    drawNoFix("track starts then");
    present();
    return;
  }

  float px, py;
  toXY(g_gps.lat, g_gps.lon, px, py);
  float cxm, cym, half;
  if (ZOOM_TBL[g_zoom] == 0) {               // fit the whole track and the current position
    float x0 = px, x1 = px, y0 = py, y1 = py;
    for (int i = 0; i < g_trkN; i++) {
      x0 = min(x0, g_trk[i].x); x1 = max(x1, g_trk[i].x);
      y0 = min(y0, g_trk[i].y); y1 = max(y1, g_trk[i].y);
    }
    cxm = (x0 + x1) / 2;
    cym = (y0 + y1) / 2;
    half = max((x1 - x0) / 2 * 26.0f / 36.0f, (y1 - y0) / 2) * 1.15f;
    if (half < 10) half = 10;
  } else {                                   // follow the current position
    cxm = px;
    cym = py;
    half = ZOOM_TBL[g_zoom];
  }
  float s = 26.0f / half;                    // pixels per metre
  auto SX = [&](float x) { return 37 + (x - cxm) * s; };
  auto SY = [&](float y) { return 37 - (y - cym) * s; };

  for (int i = 1; i < g_trkN; i++)
    mapLine(SX(g_trk[i - 1].x), SY(g_trk[i - 1].y), SX(g_trk[i].x), SY(g_trk[i].y));
  if (g_trkN) mapLine(SX(g_trk[g_trkN - 1].x), SY(g_trk[g_trkN - 1].y), SX(px), SY(py));

  if (g_trkN) {                              // start: hollow square
    float x = SX(g_trk[0].x), y = SY(g_trk[0].y);
    if (inMap(x, y, 2)) oled.drawFrame(lroundf(x) - 2, lroundf(y) - 2, 5, 5);
  }
  if (g_homeSet) {                           // home: ringed dot
    float hx, hy;
    toXY(g_homeLat, g_homeLon, hx, hy);
    float x = SX(hx), y = SY(hy);
    if (inMap(x, y, 3)) {
      oled.drawCircle(lroundf(x), lroundf(y), 3);
      oled.drawPixel(lroundf(x), lroundf(y));
    }
  }
  {                                          // you: arrow when moving, blinking dot when still
    float x = SX(px), y = SY(py);
    if (inMap(x, y, 3)) {
      if (mv && g_gps.course >= 0) drawMarker(x, y, g_gps.course);
      else if ((now / 400) % 2 || !fix) oled.drawDisc(lroundf(x), lroundf(y), 2);
    }
  }

  // north arrow and scale bar
  oled.setFont(u8g2_font_4x6_tr);
  oled.drawTriangle(70, 12, 68, 17, 72, 17);
  oled.drawStr(69, 24, "N");
  float maxM = 28 / s, nice = 1;
  while (nice * 10 <= maxM) nice *= 10;
  if (nice * 5 <= maxM) nice *= 5;
  else if (nice * 2 <= maxM) nice *= 2;
  int L = lroundf(nice * s);
  oled.setDrawColor(0);
  oled.drawBox(0, 55, L + 4, 9);
  oled.setDrawColor(1);
  oled.drawHLine(1, 62, L);
  oled.drawVLine(1, 60, 3);
  oled.drawVLine(L, 60, 3);
  fmtDist(d, sizeof(d), nice);
  oled.drawStr(2, 59, d);

  // right panel
  oled.setFont(u8g2_font_5x8_tr);
  if (ZOOM_TBL[g_zoom] == 0) rightLine(18, "ZM AUTO");
  else {
    fmtDist(d, sizeof(d), ZOOM_TBL[g_zoom]);
    snprintf(line, sizeof(line), "ZM %s", d);
    rightLine(18, line);
  }
  snprintf(line, sizeof(line), "PTS %d", g_trkN);
  rightLine(27, line);
  snprintf(line, sizeof(line), "GAP %dm", (int)g_trkStep);
  rightLine(36, line);
  if (g_trkN) {
    float dx = px - g_trk[0].x, dy = py - g_trk[0].y;
    fmtDist(d, sizeof(d), sqrtf(dx * dx + dy * dy));
    snprintf(line, sizeof(line), "ST %s", d);
    rightLine(45, line);
  }
  if (g_homeSet) {
    fmtDist(d, sizeof(d), distM(g_gps.lat, g_gps.lon, g_homeLat, g_homeLon));
    snprintf(line, sizeof(line), "HM %s", d);
  } else {
    snprintf(line, sizeof(line), "HM --");
  }
  rightLine(54, line);
  fmtDist(d, sizeof(d), g_trip.dist);
  snprintf(line, sizeof(line), "TRP %s", d);
  rightLine(63, line);
  present();
}

// ---------------------------------------------------------------------------
// HOME: way back to a saved spot. Left = distance and details, right = arrow.
static void drawHome() {
  char line[28];
  uint32_t now = millis();
  bool fix = fixOk();
  bool aheadUp = moving() && g_gps.course >= 0;
  oled.clearBuffer();
  const char *st = !g_homeSet ? "NOT SET" : !fix ? "NO FIX" : aheadUp ? "AHEAD UP" : "NORTH UP";
  snprintf(line, sizeof(line), "HOME  %s", st);
  drawHeader(line, g_homeSet && fix && (now / 500) % 2);

  const int cx = 102, cy = 37, R = 22;
  if (!g_homeSet) {
    oled.setFont(u8g2_font_6x10_tr);
    oled.drawStr(0, 22, "NO HOME SET");
    oled.setFont(u8g2_font_5x8_tr);
    oled.drawStr(0, 34, "Stand where you");
    oled.drawStr(0, 43, "want to come back");
    oled.drawStr(0, 52, "to and short-press");
    oled.drawStr(0, 61, "PRG to save it.");
    oled.drawCircle(cx, cy, R);
    oled.setFont(u8g2_font_6x10_tr);
    oled.drawStr(cx - 2, cy + 4, "?");
    present();
    return;
  }
  if (!fix) {
    drawNoFix("home is saved");
    oled.drawCircle(cx, cy, R);
    present();
    return;
  }

  double dist = distM(g_gps.lat, g_gps.lon, g_homeLat, g_homeLon);
  float brg = (float)bearingDeg(g_gps.lat, g_gps.lon, g_homeLat, g_homeLon);

  // big distance
  oled.setFont(u8g2_font_logisoso16_tf);
  const char *unit;
  if (dist < 1000) { snprintf(line, sizeof(line), "%d", (int)lround(dist)); unit = "m"; }
  else if (dist < 100000) { snprintf(line, sizeof(line), dist < 10000 ? "%.2f" : "%.1f", dist / 1000); unit = "km"; }
  else { snprintf(line, sizeof(line), "%d", (int)lround(dist / 1000)); unit = "km"; }
  oled.drawStr(0, 30, line);
  int w = oled.getStrWidth(line);
  oled.setFont(u8g2_font_5x8_tr);
  oled.drawStr(w + 3, 30, unit);

  snprintf(line, sizeof(line), "BRG %03d %s", (int)lroundf(brg) % 360, cardinal(brg));
  oled.drawStr(0, 42, line);
  float dh = g_homeAlt - g_gps.alt;
  snprintf(line, sizeof(line), "%s %dm", dh >= 0 ? "CLIMB" : "DROP", (int)lroundf(fabsf(dh)));
  oled.drawStr(0, 51, line);
  if (moving()) {
    float mins = (float)(dist / 1000.0 / g_gps.kmh * 60.0);
    if (mins < 100) snprintf(line, sizeof(line), "ETA %d min", (int)lroundf(mins));
    else snprintf(line, sizeof(line), "ETA %dh%02d", (int)mins / 60, (int)mins % 60);
  } else {
    snprintf(line, sizeof(line), "ETA -- (still)");
  }
  oled.drawStr(0, 60, line);

  // compass: north up when standing, direction of travel up when moving
  oled.drawCircle(cx, cy, R);
  float north = aheadUp ? -g_gps.course : 0;
  for (int a = 0; a < 360; a += 30) {
    float t = (a + north) * DEG_TO_RAD;
    int len = (a % 90) ? 1 : 2;
    oled.drawLine(cx + sinf(t) * (R - len), cy - cosf(t) * (R - len), cx + sinf(t) * R, cy - cosf(t) * R);
  }
  oled.setFont(u8g2_font_4x6_tr);
  {
    float t = north * DEG_TO_RAD;
    int nx = cx + sinf(t) * (R - 6), ny = cy - cosf(t) * (R - 6);
    oled.drawStr(nx - 1, ny + 3, "N");
  }
  if (aheadUp) oled.drawTriangle(cx, cy - R - 1, cx - 2, cy - R - 4, cx + 2, cy - R - 4);   // travel mark
  if (dist < 8) {                            // arrived
    oled.drawDisc(cx, cy, 4);
    oled.drawCircle(cx, cy, 8);
    oled.setFont(u8g2_font_5x8_tr);
    oled.drawStr(cx - 9, 63, "HERE");
  } else {
    drawArrow(cx, cy, R, aheadUp ? brg - g_gps.course : brg);
  }
  present();
}

// ---------------------------------------------------------------------------
// TRIP: speed and statistics. Left = big speed and altitude graph, right = numbers.
static void drawTrip() {
  char line[28], d[12];
  uint32_t now = millis();
  bool fix = fixOk();
  oled.clearBuffer();
  snprintf(line, sizeof(line), "TRIP  %s", !fix ? "NO FIX" : moving() ? "MOVING" : "STOPPED");
  drawHeader(line, moving() && (now / 500) % 2);

  oled.setFont(u8g2_font_logisoso16_tf);
  snprintf(line, sizeof(line), "%.1f", fix ? g_gps.kmh : 0.0f);
  oled.drawStr(0, 30, line);
  int w = oled.getStrWidth(line);
  oled.setFont(u8g2_font_5x8_tr);
  oled.drawStr(w + 3, 30, "km/h");

  // altitude graph, last 12.5 min, at least 10 m of range
  for (int x = 0; x < PANEL_W; x += 4) oled.drawPixel(x, 38);
  if (g_altCount > 1) {
    float lo = 1e9, hi = -1e9;
    for (int i = 0; i < g_altCount; i++) {
      float v = g_altHist[(g_altHead - g_altCount + i + PANEL_W) % PANEL_W];
      lo = min(lo, v);
      hi = max(hi, v);
    }
    float mid = (lo + hi) / 2, hh = max((hi - lo) / 2, 5.0f);
    lo = mid - hh;
    hi = mid + hh;
    int px = -1, py = -1;
    for (int i = 0; i < g_altCount; i++) {
      float v = g_altHist[(g_altHead - g_altCount + i + PANEL_W) % PANEL_W];
      int x = PANEL_W - g_altCount + i;
      int y = 63 - (int)((v - lo) / (hi - lo) * 22 + 0.5f);
      if (px >= 0) oled.drawLine(px, py, x, y);
      px = x;
      py = y;
    }
    oled.setFont(u8g2_font_4x6_tr);
    snprintf(line, sizeof(line), "%.0f", hi);
    oled.drawStr(0, 46, line);
    snprintf(line, sizeof(line), "%.0f", lo);
    oled.drawStr(0, 63, line);
  } else {
    oled.drawStr(0, 54, "altitude graph");
    oled.drawStr(0, 63, "fills in");
  }

  // right panel
  oled.setFont(u8g2_font_5x8_tr);
  fmtDist(d, sizeof(d), g_trip.dist);
  snprintf(line, sizeof(line), "DST %s", d);
  rightLine(18, line);
  snprintf(line, sizeof(line), "MAX %.1f", g_trip.maxKmh);
  rightLine(27, line);
  float avg = g_trip.movingMs > 10000 ? g_trip.dist / 1000.0f / (g_trip.movingMs / 3600000.0f) : 0;
  snprintf(line, sizeof(line), "AVG %.1f", avg);
  rightLine(36, line);
  uint32_t ms = g_trip.movingMs / 1000;
  if (ms < 3600) snprintf(line, sizeof(line), "TME %lu:%02lu", (unsigned long)(ms / 60), (unsigned long)(ms % 60));
  else snprintf(line, sizeof(line), "TME %luh%02lu", (unsigned long)(ms / 3600), (unsigned long)((ms / 60) % 60));
  rightLine(45, line);
  snprintf(line, sizeof(line), "+%d/-%dm", (int)g_trip.gain, (int)g_trip.loss);
  rightLine(54, line);
  if (fix && g_gps.fixType >= 3) snprintf(line, sizeof(line), "ALT %dm", (int)lroundf(g_gps.alt));
  else snprintf(line, sizeof(line), "ALT --");
  rightLine(63, line);
  present();
}

// ---------------------------------------------------------------------------
// ACCURACY: where the fixes land while standing still.
static void drawAccuracy() {
  char line[28];
  uint32_t now = millis();
  bool fix = fixOk();
  bool still = fix && g_gps.kmh <= ACC_STILL_KMH;
  oled.clearBuffer();
  snprintf(line, sizeof(line), "ACCURACY  %s", !fix ? "NO FIX" : still ? "STILL" : "MOVING");
  drawHeader(line, still && (now / 500) % 2);

  const int cx = 37, cy = 37;
  if (g_accN < 5) {
    if (!fix) drawNoFix("then keep still");
    else {
      oled.setFont(u8g2_font_6x10_tr);
      oled.drawStr(0, 22, still ? "COLLECTING" : "KEEP STILL");
      oled.setFont(u8g2_font_5x8_tr);
      oled.drawStr(0, 34, "Put the board down");
      oled.drawStr(0, 43, "and leave it: this");
      oled.drawStr(0, 52, "plots where each");
      oled.drawStr(0, 61, "fix lands.");
    }
  } else {
    float ring = max(g_cep95, 0.5f);
    float s = 22.0f / ring;                  // pixels per metre
    for (int d = -25; d <= 25; d += 3) {
      oled.drawPixel(cx + d, cy);
      oled.drawPixel(cx, cy + d);
    }
    oled.drawCircle(cx, cy, 22);
    int r50 = lroundf(g_cep50 * s);
    for (int a = 0; a < 360; a += 12) {      // dotted 50% ring
      float t = a * DEG_TO_RAD;
      oled.drawPixel(cx + lroundf(sinf(t) * r50), cy - lroundf(cosf(t) * r50));
    }
    int newest = (g_accHead - 1 + ACC_SAMPLES) % ACC_SAMPLES;
    for (int i = 0; i < g_accN; i++) {
      float x = cx + g_accX[i] * s, y = cy - g_accY[i] * s;
      if (!inMap(x, y, 1)) continue;
      if (i == newest) oled.drawFrame(lroundf(x) - 1, lroundf(y) - 1, 3, 3);
      else oled.drawPixel(lroundf(x), lroundf(y));
    }
    oled.setFont(u8g2_font_4x6_tr);
    oled.drawStr(0, 63, "ring=95%");
  }

  oled.setFont(u8g2_font_5x8_tr);
  snprintf(line, sizeof(line), "N %d", g_accN);
  rightLine(18, line);
  if (g_accN >= 5) {
    snprintf(line, sizeof(line), g_cep50 < 100 ? "50%% %.1fm" : "50%% %.0fm", g_cep50);
    rightLine(27, line);
    snprintf(line, sizeof(line), g_cep95 < 100 ? "95%% %.1fm" : "95%% %.0fm", g_cep95);
    rightLine(36, line);
    snprintf(line, sizeof(line), "2DRMS %.1f", g_drms2);
    rightLine(45, line);
    snprintf(line, sizeof(line), "VERT %.1fm", g_vsd);
    rightLine(54, line);
  } else {
    rightLine(27, "50% --");
    rightLine(36, "95% --");
  }
  if (g_ttffMs) snprintf(line, sizeof(line), "TTFF %lus", (unsigned long)(g_ttffMs / 1000));
  else snprintf(line, sizeof(line), "TTFF --");
  rightLine(63, line);
  present();
}

// ---------------------------------------------------------------------------
// SUN: the sun's height over the local day (left), times and position (right).
static int8_t g_sunCurve[PANEL_W];
static int g_sunKey = -1;

static void drawSun() {
  char line[28];
  oled.clearBuffer();
  bool haveTime = g_gps.yy > 0 && g_gps.hh >= 0;
  if (!haveTime || !g_gps.posKnown) {
    drawHeader("SUN", false);
    drawNoFix("needs time + place");
    present();
    return;
  }
  double lat = g_gps.lat, lon = g_gps.lon;
  int doy = dayOfYear(g_gps.dd, g_gps.mo, g_gps.yy);
  int tz = tzMinutes(lon);
  float utcMin = g_gps.hh * 60 + g_gps.mi + g_gps.ss / 60.0f;
  int loc = wrapDay(utcMin + tz);

  if (tz % 60) snprintf(line, sizeof(line), "SUN  %02d:%02d UTC%+d:%02d", loc / 60, loc % 60, tz / 60, abs(tz % 60));
  else snprintf(line, sizeof(line), "SUN  %02d:%02d UTC%+d", loc / 60, loc % 60, tz / 60);
  float az;
  float el = sunElev(lat, lon, doy, utcMin, &az);
  drawHeader(line, el > 0);

  // elevation over the local day, recomputed when the day or place changes
  int key = doy * 1000 + (int)(lat * 10) * 7 + (int)(lon * 10);
  if (key != g_sunKey) {
    g_sunKey = key;
    for (int i = 0; i < PANEL_W; i++) {
      float lm = (i + 0.5f) * 1440.0f / PANEL_W;
      float e = sunElev(lat, lon, doy, lm - tz, nullptr);
      g_sunCurve[i] = (int8_t)constrain(lroundf(e), -90, 90);
    }
  }
  const int HZ = 44;                         // horizon y; 0.36 px per degree
  for (int x = 0; x < PANEL_W; x += 2) oled.drawPixel(x, HZ);
  for (int h = 1; h < 4; h++) {              // ticks at 06, 12, 18
    int x = h * PANEL_W / 4;
    oled.drawVLine(x, HZ - 1, 3);
  }
  int py = -1;
  for (int x = 0; x < PANEL_W; x++) {
    int y = constrain(HZ - lroundf(g_sunCurve[x] * 0.36f), 11, 63);
    if (py >= 0) oled.drawLine(x - 1, py, x, y);
    py = y;
  }
  int sx = loc * PANEL_W / 1440;
  int sy = constrain(HZ - lroundf(el * 0.36f), 13, 61);
  for (int y = 11; y < 64; y += 3) oled.drawPixel(sx, y);
  if (el > 0) oled.drawDisc(sx, sy, 3);
  else oled.drawCircle(sx, sy, 3);
  oled.setFont(u8g2_font_4x6_tr);
  oled.drawStr(0, 63, "00");
  oled.drawStr(PANEL_W / 2 - 3, 63, "12");

  // right panel
  SunDay sd = sunDay(lat, lon, doy);
  oled.setFont(u8g2_font_5x8_tr);
  if (sd.polarDay || sd.polarNight) {
    rightLine(18, "RISE --");
    rightLine(27, "SET  --");
  } else {
    int r = wrapDay(sd.rise + tz), s = wrapDay(sd.set + tz);
    snprintf(line, sizeof(line), "RISE %02d:%02d", r / 60, r % 60);
    rightLine(18, line);
    snprintf(line, sizeof(line), "SET  %02d:%02d", s / 60, s % 60);
    rightLine(27, line);
  }
  int nn = wrapDay(sd.noon + tz);
  snprintf(line, sizeof(line), "NOON %02d:%02d", nn / 60, nn % 60);
  rightLine(36, line);
  int dayLen = sd.polarDay ? 1440 : sd.polarNight ? 0 : (int)lroundf(sd.set - sd.rise);
  snprintf(line, sizeof(line), "DAY %dh%02d", dayLen / 60, dayLen % 60);
  rightLine(45, line);
  snprintf(line, sizeof(line), "EL %.1f", el);
  rightLine(54, line);
  snprintf(line, sizeof(line), "AZ %03d %s", (int)lroundf(az) % 360, cardinal(az));
  rightLine(63, line);
  present();
}

// ---------------------------------------------------------------------------
// POWER: battery voltage, charge estimate, trend, graph, radio status.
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

  oled.drawFrame(0, 32, 70, 7);
  oled.drawBox(70, 34, 2, 3);
  oled.drawBox(1, 33, (int)(pct / 100.0f * 68), 5);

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

  snprintf(line, sizeof(line), "%3.0f %%", pct);
  rightLine(18, line);
  if (g_trendRefMs && g_trend != 0) snprintf(line, sizeof(line), "%+.0f mV/m", g_trend);
  else snprintf(line, sizeof(line), "TRD --");
  rightLine(27, line);
  if (g_trend < -0.5f && g_vbat > 3.3f) {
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
  rightLine(54, g_loraAsleep ? "LORA OFF" : "LORA ?");
  rightLine(63, "TX NONE");
  present();
}

// ---------------------------------------------------------------------------
static void hello() {
  Serial.printf("{\"spectra\":1,\"name\":\"Heltec V4 gps-lab\",\"board\":\"heltec_v4\",\"fw\":\"gps-lab 1.0\","
                "\"tx\":false,\"lora\":\"%s\",\"off\":[\"rf_sweep\",\"lora_rx\"],\"page\":\"%s\",\"gnss_baud\":%lu}\n",
                g_loraAsleep ? "asleep" : "no response", MODE_NAMES[g_mode], (unsigned long)GNSS_BAUD_TBL[g_gnssBaud]);
}

static void enterMode(Mode m) {
  g_mode = m;
  g_armMode = MODE_COUNT;
#if REMEMBER_PAGE
  prefs.putUChar("page", (uint8_t)m);
#endif
  Serial.printf("E,%lu,mode %s\n", (unsigned long)millis(), MODE_NAMES[m]);
}

static void nextMode() {
  Mode m = (Mode)((g_mode + 1) % MODE_COUNT);
  char buf[24];
  snprintf(buf, sizeof(buf), "PAGE: %s", MODE_NAMES[m]);
  toast(buf);
  enterMode(m);
}

static void shortPress() {
  char buf[26];
  switch (g_mode) {
    case MODE_GPS:
      g_coordFmt = (g_coordFmt + 1) % 3;
      prefs.putUChar("fmt", g_coordFmt);
      toast(FMT_NAMES[g_coordFmt]);
      break;
    case MODE_TRACK:
      g_zoom = (g_zoom + 1) % ZOOM_N;
      if (ZOOM_TBL[g_zoom] == 0) toast("ZOOM: FIT ALL");
      else {
        char d[12];
        fmtDist(d, sizeof(d), ZOOM_TBL[g_zoom]);
        snprintf(buf, sizeof(buf), "ZOOM: %s", d);
        toast(buf);
      }
      break;
    case MODE_HOME:
      if (!fixOk()) { toast("NEEDS A FIX"); break; }
      if (g_homeSet && !confirmed("AGAIN = NEW HOME")) break;
      g_homeSet = true;
      g_homeLat = g_gps.lat;
      g_homeLon = g_gps.lon;
      g_homeAlt = g_gps.alt;
      prefs.putDouble("hlat", g_homeLat);
      prefs.putDouble("hlon", g_homeLon);
      prefs.putFloat("halt", g_homeAlt);
      toast("HOME SAVED");
      Serial.printf("E,%lu,home saved\n", (unsigned long)millis());
      break;
    case MODE_TRIP:
      if (!confirmed("AGAIN = RESET TRIP")) break;
      tripReset();
      toast("TRIP + TRACK RESET");
      break;
    case MODE_ACCURACY:
      accReset();
      toast("ACCURACY RESET");
      break;
    default:
      toast("HOLD PRG: NEXT PAGE");
      break;
  }
}

void setup() {
  // Radio first: front end off, SX1262 to sleep, before anything else happens.
  femOff();
  Serial.begin(115200);
#if ARDUINO_USB_CDC_ON_BOOT
  Serial.setTxTimeoutMs(0);      // don't stall when no one is listening
#endif
  g_loraAsleep = loraSleep();
  delay(300);

  pinMode(PIN_BUTTON, INPUT_PULLUP);
  pinMode(PIN_LED, OUTPUT);
  digitalWrite(PIN_LED, LOW);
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

  prefs.begin("gpslab", false);
#if REMEMBER_PAGE
  uint8_t saved = prefs.getUChar("page", DEFAULT_MODE);
  if (saved < MODE_COUNT) g_mode = (Mode)saved;
#endif
  g_coordFmt = prefs.getUChar("fmt", 0) % 3;
  if (prefs.isKey("hlat")) {
    g_homeSet = true;
    g_homeLat = prefs.getDouble("hlat", 0);
    g_homeLon = prefs.getDouble("hlon", 0);
    g_homeAlt = prefs.getFloat("halt", 0);
  }

  oled.setBusClock(400000);
  oled.begin();
  oled.clearBuffer();
  oled.setFont(u8g2_font_6x10_tr);
  oled.drawStr(0, 12, "gps-lab 1.0");
  oled.setFont(u8g2_font_5x8_tr);
  oled.drawStr(0, 26, "RECEIVE ONLY");
  oled.drawStr(0, 36, g_loraAsleep ? "LoRa radio: asleep" : "LoRa radio: no reply");
  oled.drawStr(0, 46, "RF front end: off");
  oled.drawStr(0, 56, "no transmit code");
  oled.sendBuffer();
  delay(1500);

  gnssBegin();
  readBattery();
  Serial.printf("E,%lu,boot gps-lab: lora %s, front end off, no transmit code\n", (unsigned long)millis(),
                g_loraAsleep ? "asleep" : "did not answer (may be absent)");
  hello();
  g_lastHello = millis();
  enterMode(g_mode);
}

void loop() {
  pumpGnss();
  serviceBattery();
  if (g_newFix) {
    g_newFix = false;
    onFix();
  }
  uint32_t now = millis();
  if (now - g_altHistAt >= ALT_HIST_EVERY_MS && fixOk() && g_gps.fixType >= 3) {
    g_altHistAt = now;
    g_altHist[g_altHead] = g_gps.alt;
    g_altHead = (g_altHead + 1) % PANEL_W;
    if (g_altCount < PANEL_W) g_altCount++;
  }
  report();
  if (now - g_lastHello > 30000) {
    hello();
    g_lastHello = now;
  }

  BtnEvt e = takeButton();
  if (e == BTN_LONG) nextMode();
  else if (e == BTN_SHORT) shortPress();

  static uint32_t lastDraw = 0;
  if (now - lastDraw >= FRAME_MS) {
    lastDraw = now;
    switch (g_mode) {
      case MODE_GPS: drawGps(); break;
      case MODE_SKY: drawSky(); break;
      case MODE_TRACK: drawTrack(); break;
      case MODE_HOME: drawHome(); break;
      case MODE_TRIP: drawTrip(); break;
      case MODE_ACCURACY: drawAccuracy(); break;
      case MODE_SUN: drawSun(); break;
      case MODE_POWER: drawPower(); break;
      default: break;
    }
  }
  delay(2);
}
