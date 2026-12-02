// Renders the MeTube icon to PNGs (no dependencies; supersampled for smooth edges).
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

function crc32(buf) {
  let c, crc = ~0;
  for (const b of buf) { c = (crc ^ b) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; }
  return ~crc >>> 0;
}
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};
function png(size, draw) {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0;
      for (const [dx, dy] of [[.25, .25], [.75, .25], [.25, .75], [.75, .75]]) {
        const [pr, pg, pb] = draw((x + dx) / size, (y + dy) / size);
        r += pr; g += pg; b += pb;
      }
      const o = y * (size * 3 + 1) + 1 + x * 3;
      raw[o] = r / 4; raw[o + 1] = g / 4; raw[o + 2] = b / 4;
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
// coordinates in 0..1 (same geometry as icon.svg)
function draw(u, v) {
  const bg = [15, 15, 15], red = [255, 0, 51], white = [255, 255, 255];
  const x0 = 76 / 512, x1 = 436 / 512, y0 = 146 / 512, y1 = 366 / 512, rad = 60 / 512;
  const cx = Math.min(Math.max(u, x0 + rad), x1 - rad), cy = Math.min(Math.max(v, y0 + rad), y1 - rad);
  const inRect = u >= x0 && u <= x1 && v >= y0 && v <= y1 && Math.hypot(u - cx, v - cy) <= rad;
  if (!inRect) return bg;
  // triangle (222,206) (222,306) (310,256)
  const P = [[222, 206], [222, 306], [310, 256]].map(([a, b]) => [a / 512, b / 512]);
  const s = (p1, p2, p3) => (p1[0] - p3[0]) * (p2[1] - p3[1]) - (p2[0] - p3[0]) * (p1[1] - p3[1]);
  const pt = [u, v], d1 = s(pt, P[0], P[1]), d2 = s(pt, P[1], P[2]), d3 = s(pt, P[2], P[0]);
  const neg = d1 < 0 || d2 < 0 || d3 < 0, pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos) ? white : red;
}
for (const [name, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]])
  fs.writeFileSync(path.join(out, name), png(size, draw));
console.log('icons written');
