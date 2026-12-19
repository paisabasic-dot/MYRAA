# MYRAA CameraUSB v4

The installed board is an AI Thinker ESP32-CAM with 4 MB flash and a CH340 USB
adapter. The sketch was built with Arduino-ESP32 2.0.17 for ESP32-CAM, DIO at
40 MHz, 240 MHz CPU and PSRAM. Use the same Arduino core for its LEDC API.
The included PlatformIO project offers another way to build from source.
Close any open preview before using the serial port for programming.

The supplied `MYRAA-CameraUSB-v4.bin` is the application image for the tested
partition table at offset `0x10000`. Do not use it as a full flash image.
The previous 4 MB dump is stored separately in the local Board backup folder
and may contain private data. Keep it with this device.

## USB protocol

Use 1,000,000 baud, 8N1, no flow control. Commands are case-sensitive ASCII
lines ending in LF. The camera advertises itself while idle. A viewer
requests a size about every 650 ms and the camera stops after 3.2 seconds
without a request. The 320 mode works without PSRAM. Switching sizes with
PSRAM reconfigures the sensor and discards the previous buffered images.

| Command | Result |
| --- | --- |
| `CAM1 1600` | Start or renew 1600 × 1200 video with PSRAM |
| `CAM1 1024` | Start or renew 1024 × 768 video with PSRAM |
| `CAM1 800` | Start or renew 800 × 600 video with PSRAM, the MYRAA default |
| `CAM1 640` | Start or renew 640 × 480 video with PSRAM |
| `CAM1 320` | Start or renew 320 × 240 video |
| `CAM1 STOP` | Switch off the light and stop capture |
| `CAM2 LIGHT ON` | Keep the white LED on during this stream until switched off |
| `CAM2 LIGHT OFF` | Turn off the white LED |
| `CAM2 STATUS` | Report the current state |

The white LED on GPIO 4 uses PWM at 48/255 duty. It starts off and turns
off when capture stops. The red activity LED on GPIO 33 tracks capture.
The firmware does not use Wi-Fi or the microSD interface.

V4 keeps auto exposure and automatic gain with a 16× ceiling. Each resolution
uses a separate JPEG quality setting. The encoder increases compression if
frames approach the 128 KiB transport limit and restores quality when they
get smaller. The capture rate depends on scene detail and available light.
V3 supports up to 640 × 480. V2 uses 1,500,000 baud and a fixed LED timeout.

Both packet types start with eight ASCII bytes including LF. Integer fields
are little endian. CRC32 covers the payload indicated below.

* `USBCAM1\n` precedes a 32-bit JPEG length, 32-bit sequence, 32-bit JPEG
  CRC32, 16-bit width, 16-bit height and the JPEG. A zero length indicates
  a heartbeat with an error code or zero in the sequence field.
* `USBCAM2\n` precedes a 32-bit flags word and its 32-bit CRC32. Bits 0–3
  indicate light on, camera active, PSRAM available and light control
  available, respectively. Bit 4 indicates the v3 streaming protocol or newer.
  V4 sets bit 5. When bits 2 and 5 are set the maximum width is 1600.
  Idle heartbeats still advertise 640 for compatibility with older viewers.

Run `npm run test:camera` in the MYRAA project for the parser, viewer and
command tests. These tests use local fixtures and send no camera data.
