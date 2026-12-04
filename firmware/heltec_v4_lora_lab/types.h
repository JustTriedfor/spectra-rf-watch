#pragma once
// Types used in function signatures. They live in a header so the Arduino builder's
// auto-generated prototypes can see them.
#include <stdint.h>

enum Mode : uint8_t {
  MODE_SCAN, MODE_GPS, MODE_SKY, MODE_POWER, MODE_SWR, MODE_LISTEN, MODE_BEACON, MODE_COUNT
};

enum BtnEvt : uint8_t { BTN_NONE, BTN_SHORT, BTN_LONG };

// LISTEN / BEACON speed profile
struct Profile {
  const char *name;
  uint8_t sf;
  float bw;
  uint32_t ms;       // beacon interval
};

// SWR estimate from the reference signal's drop below the baseline
struct SwrEst { bool ok; float loss, gamma, swr, rl, sd; };
