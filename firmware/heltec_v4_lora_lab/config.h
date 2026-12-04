#pragma once
// Everything you might want to tweak. Both boards must use identical radio settings
// for LISTEN and BEACON to hear each other.

// ---- Radio (link) settings ---------------------------------------------------
// Indonesia's LPWAN allocation is around 920-923 MHz. CHECK the current rules
// before transmitting and change this if needed. Receiving/scanning is fine anywhere.
#define LORA_FREQ_MHZ    921.0f
#define LORA_BW_KHZ      125.0f
#define LORA_SF          9
#define LORA_CR          5          // 4/5
#define LORA_SYNC_WORD   0x12       // private network (Meshtastic uses 0x2B, LoRaWAN 0x34)
#define LORA_PREAMBLE    8

// Chip output power in dBm. Kept low on purpose.
#define LORA_POWER_DBM   5

// GC1109 front end (V4.2) only: 0 = PA bypass (about LORA_POWER_DBM at the antenna),
// 1 = enable the external PA (adds roughly +7 to +11 dB; keep LORA_POWER_DBM low if you
// do this so you stay within the legal limit).
#define FEM_USE_PA       0

// ---- Beacon ------------------------------------------------------------------
// Speed profiles: {name, spreading factor, bandwidth kHz, transmit interval ms}.
// Short-press PRG on the BEACON or LISTEN page to cycle them. BOTH BOARDS MUST BE ON THE
// SAME PROFILE to hear each other. Faster profiles use a lower SF and wider bandwidth, so
// packets are shorter but the range is much shorter too.
// Profile 0 must match LORA_SF / LORA_BW_KHZ above.
// Approximate airtime for the 20-byte packet: 1HZ ~185 ms, FAST ~28 ms, BLAZE ~14 ms,
// which is about 18%, 14% and 35% duty cycle. Check what duty cycle is allowed where you
// are. The display and USB logging limit the practical rate to about 25 packets per second.
#define BEACON_PROFILES { {"1HZ", 9, 125.0f, 1000}, {"FAST", 7, 250.0f, 200}, {"BLAZE", 7, 500.0f, 40} }
#define BEACON_DEFAULT_PROFILE  0

// ---- Listen ------------------------------------------------------------------
// Scaling for the signal meter and history graph (LoRa decodes well below the scan floor).
#define LISTEN_LO_DBM           -130.0f
#define LISTEN_HI_DBM           -50.0f

// ---- Spectrum scan -----------------------------------------------------------
// The band is split into SCAN_RANGES even slices. Short-press PRG to step through them.
// Default: 5 ranges x 25 bins x 0.2 MHz = 903-928 MHz, i.e. 5 MHz per range:
//   903-908, 908-913, 913-918, 918-923 (Indonesian LPWAN + the default link channel), 923-928
#define SCAN_START_MHZ        903.0f
#define SCAN_STEP_MHZ         0.2f
#define SCAN_RANGES           5
#define SCAN_BINS_PER_RANGE   25

// The SX1262 restarts its RSSI averaging every time it enters receive mode: at 125 kHz the
// reading climbs from -127.5 dBm to the real level over about 6 ms. Reading earlier gives
// numbers that are far too low, so each bin waits this long (GNSS and the button are
// serviced meanwhile) and then averages a few reads.
#define SCAN_SETTLE_US        6500
#define SCAN_SAMPLES          3
#define SCAN_SAMPLE_GAP_US    400

// Display scaling for the spectrum and waterfall.
#define SCAN_LO_DBM           -100.0f
#define SCAN_HI_DBM           -50.0f
#define SCAN_BUSY_MARGIN_DB   8.0f  // a bin counts as "busy" this far above the range floor

// ---- GNSS (L76K on the V4 expansion kit) ----------------------------------------
#define GNSS_BAUDS            {9600, 115200, 38400}  // tried in turn until NMEA arrives
#define GNSS_SAT_TIMEOUT_MS   10000                  // drop satellites not reported for this long

// ---- Battery ---------------------------------------------------------------------
// Voltage divider on GPIO1, switched on by GPIO37. Same factor Meshtastic uses for the V4.
#define BAT_DIVIDER           (4.9f * 1.045f)
#define BAT_EVERY_MS          2000    // read the battery this often
#define BAT_HIST_EVERY_MS     5000    // one point on the POWER graph this often (75 points = ~6 min)

// ---- SWR estimate ----------------------------------------------------------------
// The board can't measure reflected power (there's no directional coupler). Instead it
// watches a steady signal it can always hear and compares it with a baseline you save with a
// known-good antenna. Antenna mismatch loses the same share of power when receiving as when
// transmitting, so a drop below the baseline gives an SWR estimate.
// Reference: the strongest few bins of one scan range. Range 4 (923-928 MHz) holds the
// GSM-900 downlink carriers above 925 MHz, which transmit around the clock.
#define SWR_REF_RANGE         4
#define SWR_REF_TOPN          3       // average of the N strongest bins
#define SWR_MIN_SNR_DB        8.0f    // the reference must stand this far above the floor
#define SWR_SMOOTH            0.3f    // smoothing of the reference level (0..1, higher = faster)

// ---- Buttons / pages ---------------------------------------------------------
#define LONG_PRESS_MS         700     // long press = next page; short press = page action
// Pages: 0 SCAN, 1 GPS, 2 SKY, 3 POWER, 4 SWR, 5 LISTEN, 6 BEACON
#define DEFAULT_MODE          0
#define REMEMBER_PAGE         1       // start on the last page used (never on BEACON)
