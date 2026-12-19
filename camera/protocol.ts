import { crc32 } from "node:zlib";
import { isCameraWidth } from "../shared/camera";

// CameraUSB.ino sends a 24-byte little-endian header followed by a JPEG.
// A size of zero is a heartbeat, with a camera error code in the sequence field.
const signature = Buffer.from("USBCAM1\n");
const statusSignature = Buffer.from("USBCAM2\n");
const headerSize = 24;
export const maxJpeg = 128 * 1024;

export function isJpeg(data: Buffer): boolean {
  return data.length >= 4 && data.length <= maxJpeg
    && data.readUInt16BE(0) === 0xffd8 && data.readUInt16BE(data.length - 2) === 0xffd9;
}

export class UsbDecoder {
  private pending: Buffer = Buffer.alloc(0);
  private assembling?: { data: Buffer; offset: number };
  accepted = 0;
  discarded = 0;

  *feed(chunk: Buffer): Generator<{ jpeg?: Buffer; error?: number; width: number; light?: boolean }> {
    // Large JPEGs arrive over many small serial reads. Fill the known packet
    // length once, keeping the original packet for CRC error recovery.
    const part = this.assembling;
    if (part) {
      const used = chunk.copy(part.data, part.offset);
      part.offset += used;
      if (part.offset < part.data.length) return;
      this.assembling = undefined;
      this.pending = used === chunk.length ? part.data : Buffer.concat([part.data, chunk.subarray(used)]);
    } else {
      this.pending = Buffer.concat([this.pending, chunk]);
    }
    while (true) {
      const frame = this.pending.indexOf(signature);
      const status = frame === 0 ? -1 : this.pending.indexOf(statusSignature);
      const start = frame < 0 || (status >= 0 && status < frame) ? status : frame;
      if (start < 0) {
        this.pending = this.pending.subarray(1 - signature.length);
        return;
      }
      const packet = this.pending = this.pending.subarray(start);
      if (start === status) {
        if (packet.length < 16) return;
        const flags = packet.readUInt32LE(8);
        if (crc32(packet.subarray(8, 12)) !== packet.readUInt32LE(12)) {
          this.pending = packet.subarray(1);
          continue;
        }
        this.pending = packet.subarray(16);
        const width = flags & 4 ? (flags & 32 ? 1600 : 640) : 320;
        if (flags & (8 | 32)) yield { width, light: flags & 8 ? !!(flags & 1) : undefined };
        continue;
      }
      if (packet.length < headerSize) return;
      const size = packet.readUInt32LE(8);
      const number = packet.readUInt32LE(12);
      const crc = packet.readUInt32LE(16);
      const width = packet.readUInt16LE(20);
      const height = packet.readUInt16LE(22);
      const validSize = isCameraWidth(width) && width * 3 === height * 4;
      if (!size && !crc && (validSize || (number && !width && !height))) {
        this.pending = packet.subarray(headerSize);
        yield { width, error: number };
        continue;
      }
      if (validSize && size >= 4 && size <= maxJpeg) {
        const end = headerSize + size;
        if (packet.length < end) {
          const data = Buffer.allocUnsafe(end);
          this.assembling = { data, offset: packet.copy(data) };
          this.pending = Buffer.alloc(0);
          return;
        }
        const jpeg = packet.subarray(headerSize, end);
        if (isJpeg(jpeg) && crc32(jpeg) === crc) {
          this.pending = packet.subarray(end);
          this.accepted++;
          yield { width, jpeg };
          continue;
        }
      }
      // An incomplete or corrupt packet can contain the next packet's prefix.
      this.discarded++;
      this.pending = packet.subarray(1);
    }
  }
}

/** Occasional damaged frames are normal. Reopen a persistently lossy adapter. */
export function needsUsbRetry(good: number, bad: number) {
  return bad >= 12 && bad * 2 >= good;
}

/** Read the existing USB viewer's multipart stream without keeping old frames. */
export async function* viewerFrames(body: AsyncIterable<Uint8Array>) {
  let pending: Buffer = Buffer.alloc(0);
  for await (const chunk of body) {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length) {
      const end = pending.indexOf("\r\n\r\n");
      if (end < 0) {
        if (pending.length > 1024) throw new Error("Invalid camera header");
        break;
      }
      const header = pending.toString("ascii", 0, end);
      const length = Number(/Content-Length: (\d+)/i.exec(header)?.[1]);
      if (!header.includes("--usbframe") || !Number.isInteger(length) || length < 4 || length > maxJpeg) {
        throw new Error("Invalid USB viewer frame");
      }
      if (pending.length < end + 4 + length) break;
      const jpeg = pending.subarray(end + 4, end + 4 + length);
      pending = pending.subarray(end + 4 + length);
      if (isJpeg(jpeg)) yield jpeg;
    }
  }
}
