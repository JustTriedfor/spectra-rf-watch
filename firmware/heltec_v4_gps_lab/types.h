#pragma once
#include <stdint.h>

// Kept in a header so the Arduino IDE's generated prototypes can see them.
enum Mode : uint8_t { MODE_GPS, MODE_SKY, MODE_TRACK, MODE_HOME, MODE_TRIP, MODE_ACCURACY, MODE_SUN, MODE_POWER, MODE_COUNT };
enum BtnEvt : uint8_t { BTN_NONE, BTN_SHORT, BTN_LONG };

// Sun times for one day, in minutes after midnight UTC.
struct SunDay { bool polarDay, polarNight; float rise, set, noon; };
