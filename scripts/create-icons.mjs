import { mkdir, writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { crc32 } from "./checksum.mjs";

const directory = fileURLToPath(new URL("../extension/icons/", import.meta.url));
await mkdir(directory, { recursive: true });

function chunk(type, content) {
  const name = Buffer.from(type);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(content.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([name, content])));
  return Buffer.concat([length, name, content, checksum]);
}

function segmentDistance(x, y, a, b) {
  const vx = b[0] - a[0], vy = b[1] - a[1];
  const t = Math.max(0, Math.min(1, ((x - a[0]) * vx + (y - a[1]) * vy) / (vx * vx + vy * vy)));
  return Math.hypot(x - a[0] - t * vx, y - a[1] - t * vy);
}

const segments = [
  [[44, 31], [80, 31]], [[80, 31], [94, 43]], [[94, 43], [94, 53]],
  [[94, 53], [80, 65]], [[80, 65], [57, 65]],
  [[67, 54], [56, 65]], [[56, 65], [67, 76]],
  [[45, 97], [95, 97]]
];

for (const size of [16, 32, 48, 128]) {
  const bytes = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, alpha = 0;
      for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) {
        const px = (x + (sx + .5) / 4) / size * 128;
        const py = (y + (sy + .5) / 4) / size * 128;
        const dx = Math.max(Math.abs(px - 64) - 36, 0);
        const dy = Math.max(Math.abs(py - 64) - 36, 0);
        if (Math.hypot(dx, dy) > 25) continue;
        const white = Math.hypot(px - 31, py - 31) < 8 ||
          Math.hypot(px - 31, py - 97) < 8 ||
          segments.some(([a, c]) => segmentDistance(px, py, a, c) < 4);
        r += white ? 255 : 22;
        g += white ? 255 : 125;
        b += white ? 255 : 113;
        alpha++;
      }
      const offset = y * (size * 4 + 1) + 1 + x * 4;
      if (alpha) {
        bytes[offset] = Math.round(r / alpha);
        bytes[offset + 1] = Math.round(g / alpha);
        bytes[offset + 2] = Math.round(b / alpha);
        bytes[offset + 3] = Math.round(alpha / 16 * 255);
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header), chunk("IDAT", deflateSync(bytes)), chunk("IEND", Buffer.alloc(0))
  ]);
  await writeFile(directory + "/icon-" + size + ".png", png);
}
console.log("Created extension icons: 16, 32, 48, 128 px.");
