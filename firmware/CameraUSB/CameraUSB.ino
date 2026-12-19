// MYRAA CameraUSB v4. AI Thinker ESP32-CAM, Arduino-ESP32 2.0.17.
// No Wi-Fi, SD card, or external service is used.
#include <Arduino.h>
#include "esp_camera.h"
#include "esp_rom_crc.h"

constexpr uint32_t BAUD = 1000000;
constexpr int POWER_DOWN = 32;
constexpr int RED_LED = 33;  // Active low on AI Thinker boards.
constexpr int WHITE_LED = 4;
constexpr int LIGHT_CHANNEL = 6; // Timer 3, separate from the camera's XCLK.
// A live viewer renews every 650 ms. A short Windows stall should not reset
// the camera. Explicit STOP and loss of the viewer still shut down the LED.
constexpr uint32_t LEASE_MS = 3200;
constexpr uint8_t MAGIC[] = {'U','S','B','C','A','M','1','\n'};
constexpr uint8_t STATUS_MAGIC[] = {'U','S','B','C','A','M','2','\n'};

static bool active = false;
static bool requested = false;
static bool hasRam = false;
static uint16_t requestedWidth = 800, activeWidth = 0;
static uint32_t lastRequest = 0, lastHello = 0, lastError = 0;
static uint32_t sequence = 0, errorCode = 0;
static bool lightReady = false, light = false;
static uint32_t lastStatus = 0;
static uint8_t discard = 0;
static uint8_t cameraFails = 0;
static int jpegQuality = 12;
static uint8_t smallPackets = 0;

static framesize_t sizeFor(uint16_t width) {
  switch (width) {
    case 1600: return FRAMESIZE_UXGA;
    case 1024: return FRAMESIZE_XGA;
    case 800: return FRAMESIZE_SVGA;
    case 640: return FRAMESIZE_VGA;
    default: return FRAMESIZE_QVGA;
  }
}

// Lower OV2640 values retain finer detail. Keep the selected quality even
// when there is motion or texture, unless the transport limit is at risk.
static int qualityFor(uint16_t width) {
  switch (width) {
    case 1600: return 10;
    case 1024: return 11;
    case 800: return 13;
    case 640: return 18;
    default: return 24;
  }
}

// Out-of-band status keeps the original USBCAM1 JPEG packet format intact.
static void statusPacket() {
  uint32_t flags = 32 | 16 | (light ? 1 : 0) | (active ? 2 : 0) | (hasRam ? 4 : 0) | (lightReady ? 8 : 0);
  uint8_t *data = reinterpret_cast<uint8_t *>(&flags);
  uint32_t crc = esp_rom_crc32_le(0, data, 4);
  Serial.write(STATUS_MAGIC, sizeof(STATUS_MAGIC));
  Serial.write(data, 4);
  Serial.write(reinterpret_cast<uint8_t *>(&crc), 4);
  lastStatus = millis();
}

static void setLight(bool on) {
  on = on && active && requested && lightReady;
  if (on != light) {
    light = on;
    if (lightReady) ledcWrite(LIGHT_CHANNEL, light ? 48 : 0);
  }
  statusPacket();
}

// Little-endian header: 8-byte signature, length, sequence, CRC32, width, height.
// A zero-length packet is a heartbeat. Its sequence holds an error code or 0.
static void header(uint32_t length, uint32_t number, uint32_t crc, uint16_t w, uint16_t h) {
  uint32_t fields[4] = {length, number, crc, uint32_t(w) | (uint32_t(h) << 16)};
  Serial.write(MAGIC, sizeof(MAGIC));
  Serial.write(reinterpret_cast<const uint8_t *>(fields), sizeof(fields));
}

static void stopCamera() {
  if (light) setLight(false);
  if (active) esp_camera_deinit();
  active = false;
  pinMode(POWER_DOWN, OUTPUT);
  digitalWrite(POWER_DOWN, HIGH);
  digitalWrite(RED_LED, HIGH);
  statusPacket();
}

static void failCamera(uint32_t code) {
  stopCamera();
  errorCode = code;
  lastError = millis();
  header(0, errorCode, 0, 0, 0);
  if (++cameraFails >= 3) {
    delay(200);
    ESP.restart();
  }
}

// Allow the sensor to use more gain indoors while leaving exposure automatic
// for daylight. Some sensor drivers reset these registers on a mode change.
static void tuneExposure(sensor_t *sensor) {
  if (!sensor) return;
  sensor->set_exposure_ctrl(sensor, 1);
  sensor->set_gain_ctrl(sensor, 1);
  sensor->set_gainceiling(sensor, GAINCEILING_16X);
  sensor->set_ae_level(sensor, 1);
  sensor->set_whitebal(sensor, 1);
  sensor->set_awb_gain(sensor, 1);
  if (sensor->id.PID == OV2640_PID) {
    sensor->set_raw_gma(sensor, 1);
    sensor->set_bpc(sensor, 1);
    sensor->set_wpc(sensor, 1);
    sensor->set_lenc(sensor, 1);
  }
}

// Avoid dropping every frame in a very detailed scene. Recover quality
// gradually when headroom returns. A 128 KiB packet takes at most 1.32 s.
static void adaptCompression(size_t length) {
  int next = jpegQuality;
  if (length > 115 * 1024) {
    next = min(48, jpegQuality + (length > 128 * 1024 ? 5 : 2));
    smallPackets = 0;
  } else if (length < 84 * 1024 && jpegQuality > qualityFor(activeWidth)) {
    if (++smallPackets >= 5) {
      --next;
      smallPackets = 0;
    }
  } else smallPackets = 0;
  if (next != jpegQuality) {
    sensor_t *s = esp_camera_sensor_get();
    if (s && s->set_quality(s, next) == 0) jpegQuality = next;
  }
}

// Allocate for UXGA once, then switch the sensor in place. Drop the old buffers
// so a size change never relabels an already captured image.
static bool selectSize() {
  sensor_t *sensor = esp_camera_sensor_get();
  activeWidth = hasRam ? requestedWidth : 320;
  if (!sensor || sensor->set_framesize(sensor, sizeFor(activeWidth)) != 0) {
    failCamera(0x20002);
    return false;
  }
  smallPackets = 0;
  jpegQuality = qualityFor(activeWidth);
  sensor->set_quality(sensor, jpegQuality);
  tuneExposure(sensor);
  discard = hasRam ? 2 : 1;
  return true;
}

static bool startCamera() {
  camera_config_t c = {};
  c.pin_pwdn = POWER_DOWN;
  c.pin_reset = -1;
  c.pin_xclk = 0;
  c.pin_sccb_sda = 26;
  c.pin_sccb_scl = 27;
  c.pin_d0 = 5;
  c.pin_d1 = 18;
  c.pin_d2 = 19;
  c.pin_d3 = 21;
  c.pin_d4 = 36;
  c.pin_d5 = 39;
  c.pin_d6 = 34;
  c.pin_d7 = 35;
  c.pin_vsync = 25;
  c.pin_href = 23;
  c.pin_pclk = 22;
  c.xclk_freq_hz = 20000000;
  c.ledc_timer = LEDC_TIMER_0;
  c.ledc_channel = LEDC_CHANNEL_0;
  c.pixel_format = PIXFORMAT_JPEG;
  c.frame_size = hasRam ? FRAMESIZE_UXGA : FRAMESIZE_QVGA;
  c.jpeg_quality = qualityFor(hasRam ? requestedWidth : 320);
  c.fb_count = hasRam ? 2 : 1;
  c.fb_location = hasRam ? CAMERA_FB_IN_PSRAM : CAMERA_FB_IN_DRAM;
  c.grab_mode = hasRam ? CAMERA_GRAB_LATEST : CAMERA_GRAB_WHEN_EMPTY;
  esp_err_t rc = esp_camera_init(&c);
  if (rc != ESP_OK) {
    failCamera(uint32_t(rc));
    return false;
  }
  active = true;
  errorCode = 0;
  digitalWrite(RED_LED, LOW);
  if (!selectSize()) return false;
  statusPacket();
  return true;
}

static void readCommands() {
  static char line[24];
  static size_t pos = 0;
  static bool invalid = false;
  while (Serial.available()) {
    int ch = Serial.read();
    if (ch == '\n') {
      line[invalid ? 0 : pos] = 0;
      invalid = false;
      if (!strcmp(line, "CAM1 640") || !strcmp(line, "CAM1 320") ||
          !strcmp(line, "CAM1 800") || !strcmp(line, "CAM1 1024") ||
          !strcmp(line, "CAM1 1600")) {
        requested = true;
        requestedWidth = hasRam ? atoi(line + 5) : 320;
        lastRequest = millis();
      } else if (!strcmp(line, "CAM1 STOP")) {
        requested = false;
        setLight(false);
      } else if (!strcmp(line, "CAM2 LIGHT ON")) {
        setLight(true);
      } else if (!strcmp(line, "CAM2 LIGHT OFF")) {
        setLight(false);
      } else if (!strcmp(line, "CAM2 STATUS")) {
        statusPacket();
      }
      pos = 0;
    } else if (ch >= 32 && ch < 127 && pos < sizeof(line) - 1) {
      line[pos++] = char(ch);
    } else if (ch != '\r') {
      invalid = true;
    }
  }
}

void setup() {
  pinMode(WHITE_LED, OUTPUT);
  digitalWrite(WHITE_LED, LOW);
  lightReady = ledcSetup(LIGHT_CHANNEL, 5000, 8) != 0;
  if (lightReady) {
    ledcWrite(LIGHT_CHANNEL, 0);
    ledcAttachPin(WHITE_LED, LIGHT_CHANNEL);
  }
  pinMode(RED_LED, OUTPUT);
  hasRam = psramFound();
  Serial.setRxBufferSize(1024);
  Serial.begin(BAUD);
  stopCamera();
  header(0, 0, 0, hasRam ? 640 : 320, hasRam ? 480 : 240);
}

void loop() {
  readCommands();
  const uint32_t now = millis();
  if (now - lastRequest >= LEASE_MS) requested = false;
  if (!requested || (errorCode && now - lastError < 1000)) {
    if (active) stopCamera();
    if (!requested) errorCode = 0;
    if (now - lastHello >= 160) {
      statusPacket();
      header(0, errorCode, 0, hasRam ? 640 : 320, hasRam ? 480 : 240);
      lastHello = now;
    }
    delay(5);
    return;
  }
  if (active && activeWidth != requestedWidth && !selectSize()) return;
  if (!active && !startCamera()) return;
  if (millis() - lastStatus >= 500) statusPacket();

  camera_fb_t *fb = esp_camera_fb_get();
  if (!fb) {
    failCamera(0x20001);
    return;
  }
  if (discard) {
    --discard;
  } else if (fb->width == activeWidth && fb->len >= 4 && fb->format == PIXFORMAT_JPEG) {
    cameraFails = 0;
    if (fb->len <= 128 * 1024) {
      const uint32_t crc = esp_rom_crc32_le(0, fb->buf, fb->len);
      header(fb->len, ++sequence, crc, fb->width, fb->height);
      Serial.write(fb->buf, fb->len);
    }
    adaptCompression(fb->len);
  }
  esp_camera_fb_return(fb);
  delay(1);
}
