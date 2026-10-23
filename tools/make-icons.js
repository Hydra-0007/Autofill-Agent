// Draws the extension icons (form lines + AI sparkle on an indigo tile) and
// writes autofill-extension/icons/icon{16,48,128}.png. No dependencies.
// Usage: node tools/make-icons.js
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const OUT = path.join(__dirname, "..", "autofill-extension", "icons");
const SS = 4; // supersampling per axis, for smooth edges

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const TOP = hex("#7c7ff7");
const BOTTOM = hex("#4338ca");

function roundedRect(x, y, x0, y0, x1, y1, r) {
  const cx = Math.max(x0 + r, Math.min(x, x1 - r));
  const cy = Math.max(y0 + r, Math.min(y, y1 - r));
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r && x >= x0 && x <= x1 && y >= y0 && y <= y1;
}

// A 4-point sparkle: sqrt|u| + sqrt|v| <= 1.
const sparkle = (x, y, cx, cy, r) => Math.sqrt(Math.abs((x - cx) / r)) + Math.sqrt(Math.abs((y - cy) / r)) <= 1;

function design(size) {
  const m = size >= 128 ? 0.08 : size >= 48 ? 0.04 : 0; // Chrome wants padding on the big icon
  const small = size <= 16;
  const bars = small
    ? [[0.2, 0.44, 0.56, 0.12], [0.2, 0.7, 0.66, 0.12]]
    : [[0.22, 0.42, 0.58, 0.075], [0.22, 0.56, 0.5, 0.075], [0.22, 0.7, 0.66, 0.075]];
  const sparkles = small ? [[0.71, 0.28, 0.22]] : [[0.7, 0.29, 0.17], [0.83, 0.5, 0.075]];
  return {
    tile: (x, y) => roundedRect(x, y, m, m, 1 - m, 1 - m, (1 - 2 * m) * 0.22),
    glyph: (x, y) => {
      // Glyph coordinates are relative to the tile, not the padded image.
      const u = (x - m) / (1 - 2 * m);
      const v = (y - m) / (1 - 2 * m);
      return bars.some(([x0, cy, x1, h]) => roundedRect(u, v, x0, cy - h / 2, x1, cy + h / 2, h / 2)) ||
        sparkles.some(([cx, cy, r]) => sparkle(u, v, cx, cy, r));
    },
  };
}

function render(size) {
  const { tile, glyph } = design(size);
  const rgba = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let tileCov = 0;
      let glyphCov = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (px + (sx + 0.5) / SS) / size;
          const y = (py + (sy + 0.5) / SS) / size;
          if (!tile(x, y)) continue;
          tileCov++;
          if (glyph(x, y)) glyphCov++;
        }
      }
      const a = tileCov / (SS * SS);
      const g = tileCov ? glyphCov / tileCov : 0;
      const t = (px + py) / (2 * size); // diagonal gradient
      const bg = TOP.map((c, i) => c + (BOTTOM[i] - c) * t);
      const o = (py * size + px) * 4;
      for (let i = 0; i < 3; i++) rgba[o + i] = Math.round(bg[i] + (255 - bg[i]) * g);
      rgba[o + 3] = Math.round(a * 255);
    }
  }
  return rgba;
}

function png(size, rgba) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

for (const size of [16, 48, 128]) {
  const file = path.join(OUT, `icon${size}.png`);
  fs.writeFileSync(file, png(size, render(size)));
  console.log("wrote", path.relative(process.cwd(), file));
}
