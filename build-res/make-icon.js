// 生成应用图标 build-res/icon.ico（16~256 多尺寸，PNG 压缩条目），仅依赖 Node 内置模块（zlib）。
// 图案：深紫渐变圆角方块 + 白色 "C" 形圆环。
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function crc32(buf) {
  let c, crc = ~0;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return ~crc >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}
function mix(a, b, t) { return a + (b - a) * t; }
// 以 4x 超采样渲染，保证小尺寸边缘平滑
function render(size) {
  const S = size * 4, out = Buffer.alloc(S * S * 4);
  const r = S * 0.24, cx = S / 2, cy = S / 2;
  const ring = S * 0.30, thick = S * 0.115, gap = S * 0.075; // "C" 的开口半宽
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    // 圆角方块覆盖测试
    let inside = false;
    if (x >= 0 && x < S && y >= 0 && y < S) {
      const qx = Math.max(r - x, x - (S - 1 - r), 0), qy = Math.max(r - y, y - (S - 1 - r), 0);
      inside = qx * qx + qy * qy <= r * r;
    }
    let R = 0, G = 0, B = 0, A = 0;
    if (inside) {
      const t = (x + y) / (2 * S);
      R = mix(42, 96, t); G = mix(46, 70, t); B = mix(58, 120, t); A = 255;
      const dx = x + 0.5 - cx, dy = y + 0.5 - cy, d = Math.sqrt(dx * dx + dy * dy);
      const ang = Math.atan2(dy, dx); // -pi..pi，开口朝右（ang 接近 0）
      const inRing = d >= ring - thick / 2 && d <= ring + thick / 2;
      const open = Math.abs(ang) < Math.asin(Math.min(1, gap / Math.max(d, 1)));
      if (inRing && !open) { R = 255; G = 255; B = 255; }
    }
    const o = (y * S + x) * 4; out[o] = R; out[o + 1] = G; out[o + 2] = B; out[o + 3] = A;
  }
  // 4x4 盒式降采样
  const res = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let a = 0, cr = 0, cg = 0, cb = 0;
    for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
      const o = ((y * 4 + j) * S + x * 4 + i) * 4, w = out[o + 3] / 255;
      a += w; cr += out[o] * w; cg += out[o + 1] * w; cb += out[o + 2] * w;
    }
    const o = (y * size + x) * 4, aa = a / 16;
    res[o] = a ? Math.round(cr / a) : 0; res[o + 1] = a ? Math.round(cg / a) : 0; res[o + 2] = a ? Math.round(cb / a) : 0; res[o + 3] = Math.round(aa * 255);
  }
  return res;
}
const sizes = [16, 24, 32, 48, 64, 128, 256];
const pngs = sizes.map(s => png(s, s, render(s)));
const head = Buffer.alloc(6 + 16 * sizes.length);
head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(sizes.length, 4);
let off = head.length;
sizes.forEach((s, i) => {
  const e = 6 + i * 16, d = s >= 256 ? 0 : s;
  head[e] = d; head[e + 1] = d; head[e + 2] = 0; head[e + 3] = 0;
  head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
  head.writeUInt32LE(pngs[i].length, e + 8); head.writeUInt32LE(off, e + 12);
  off += pngs[i].length;
});
const out = path.join(__dirname, 'icon.ico');
fs.writeFileSync(out, Buffer.concat([head, ...pngs]));
fs.writeFileSync(path.join(__dirname, 'preview-64.png'), pngs[4]);
console.log('icon written: ' + out + ' (' + fs.statSync(out).size + ' bytes)');
