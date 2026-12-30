'use strict';
/* 32×32 应用/托盘图标：不依赖外部图片，运行时生成 PNG */
const zlib = require('zlib');

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}

// 画一个「文档 + 折角」的图标
function makeIcon(size) {
  const s = size || 32;
  const px = Buffer.alloc(s * s * 4);
  const set = (x, y, r, g, b, a) => {
    if (x < 0 || y < 0 || x >= s || y >= s) return;
    const i = (y * s + x) * 4;
    px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = a === undefined ? 255 : a;
  };
  const rad = Math.max(4, Math.round(s * 0.18));
  const inRound = (x, y, x0, y0, x1, y1, r) => {
    if (x < x0 || y < y0 || x >= x1 || y >= y1) return false;
    const cx = x < x0 + r ? x0 + r : x > x1 - 1 - r ? x1 - 1 - r : x;
    const cy = y < y0 + r ? y0 + r : y > y1 - 1 - r ? y1 - 1 - r : y;
    const dx = x - cx, dy = y - cy;
    return dx * dx + dy * dy <= r * r || (x >= x0 + r && x <= x1 - 1 - r) || (y >= y0 + r && y <= y1 - 1 - r);
  };
  // 底色
  for (let y = 0; y < s; y++) {
    for (let x = 0; x < s; x++) {
      if (inRound(x, y, 0, 0, s, s, rad)) set(x, y, 47, 107, 255, 255);
    }
  }
  // 纸面
  const px0 = Math.round(s * 0.26), py0 = Math.round(s * 0.16);
  const px1 = Math.round(s * 0.74), py1 = Math.round(s * 0.84);
  const fold = Math.round(s * 0.13);
  for (let y = py0; y < py1; y++) {
    for (let x = px0; x < px1; x++) {
      // 右上折角
      if (x > px1 - 1 - fold && y < py0 + fold && (x - (px1 - 1 - fold)) > (y - py0)) continue;
      set(x, y, 255, 255, 255, 255);
    }
  }
  // 右上折角：把切掉的三角填成浅蓝，形成折纸效果
  for (let y = py0; y < py0 + fold; y++) {
    for (let x = px1 - fold + (y - py0); x < px1; x++) {
      set(x, y, 219, 229, 244, 255);
    }
  }
  // 文字线条
  const lines = [0.40, 0.52, 0.64, 0.74];
  for (const ly of lines) {
    const y = Math.round(s * ly);
    const w = ly > 0.70 ? 0.34 : 0.46;
    for (let x = px0 + Math.round(s * 0.08); x < px0 + Math.round(s * (0.08 + w)); x++) set(x, y, 150, 168, 196, 255);
  }

  // PNG 编码
  const raw = Buffer.alloc((s * 4 + 1) * s);
  for (let y = 0; y < s; y++) {
    raw[y * (s * 4 + 1)] = 0;
    px.copy(raw, y * (s * 4 + 1) + 1, y * s * 4, (y + 1) * s * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(s, 0);
  ihdr.writeUInt32BE(s, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

module.exports = { makeIcon };
