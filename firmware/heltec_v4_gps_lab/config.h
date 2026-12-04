#pragma once
// gps-lab: receive-only GNSS firmware for the Heltec V4. It contains no LoRa transmit code
// at all: the radio library isn't even compiled in. At boot the SX1262 gets one command,
// "go to sleep", and the RF front end's power supply is switched off.

// ---- GNSS (L76K on the V4 expansion kit) ----------------------------------------
#define GNSS_BAUDS            {9600, 115200, 38400}  // tried in turn until NMEA arrives
#define GNSS_SAT_TIMEOUT_MS   10000                  // drop satellites not reported for this long
#define FIX_MAX_HDOP          5.0f    // fixes worse than this are left out of track, trip and accuracy

// ---- TRACK page --------------------------------------------------------------------
#define TRACK_POINTS          400     // breadcrumbs kept in memory
#define TRACK_MIN_STEP_M      3.0f    // spacing between breadcrumbs; doubles each time memory fills
// Map zoom steps (short press), as the distance from the centre to the top edge in metres.
// 0 = fit the whole track.
#define TRACK_ZOOMS           {0, 25, 100, 500, 2000, 10000}

// ---- TRIP page ---------------------------------------------------------------------
#define TRIP_MOVING_KMH       1.5f    // slower than this counts as standing still
#define TRIP_STEP_M           5.0f    // distance is added in steps of at least this (filters GPS jitter)
#define TRIP_ALT_STEP_M       3.0f    // climb and descent are counted in steps of at least this
#define ALT_HIST_EVERY_MS     10000   // one point on the altitude graph this often (75 points = 12.5 min)

// ---- ACCURACY page -----------------------------------------------------------------
#define ACC_SAMPLES           120     // fixes kept for the scatter plot (2 minutes at 1 Hz)
#define ACC_STILL_KMH         1.5f    // only fixes taken while standing still are used
#define ACC_RESET_M           50.0f   // start over when a fix lands this far from the average

// ---- SUN page / local time ---------------------------------------------------------
// Offset of your local time from UTC, in minutes (420 = UTC+7, -300 = UTC-5).
// 9999 = guess it from the longitude (15 degrees per hour). The guess ignores daylight
// saving time and political time zones, so set it if your clock looks wrong.
#define LOCAL_UTC_OFFSET_MIN  9999

// ---- Battery -----------------------------------------------------------------------
// Voltage divider on GPIO1, switched on by GPIO37. Same factor Meshtastic uses for the V4.
#define BAT_DIVIDER           (4.9f * 1.045f)
#define BAT_EVERY_MS          2000    // read the battery this often
#define BAT_HIST_EVERY_MS     5000    // one point on the POWER graph this often (75 points = ~6 min)

// ---- Buttons / pages ---------------------------------------------------------------
#define LONG_PRESS_MS         700     // long press = next page; short press = page action
#define CONFIRM_MS            3000    // "press again" window for actions that erase something
// Pages: 0 GPS, 1 SKY, 2 TRACK, 3 HOME, 4 TRIP, 5 ACCURACY, 6 SUN, 7 POWER
#define DEFAULT_MODE          0
#define REMEMBER_PAGE         1       // start on the last page used
#define FRAME_MS              100     // screen refresh interval
