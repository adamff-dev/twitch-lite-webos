// Build sin dependencias: inlina CSS + JS en un único index.html (1 sola petición al arrancar)
// y genera los iconos PNG. Salida: dist/
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'app');
const out = path.join(root, 'dist');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

const clientId = (process.env.TWITCH_CLIENT_ID || '').trim();
if (clientId && !/^[a-z0-9]+$/i.test(clientId)) throw new Error('TWITCH_CLIENT_ID no válido');
const read = (p) => {
  const s = fs.readFileSync(path.join(src, p), 'utf8');
  return p === 'js/config.js' && clientId ? s.replace(/CLIENT_ID: '[^']*'/, `CLIENT_ID: '${clientId}'`) : s;
};

const minCss = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').replace(/\s*([{};:,>])\s*/g, '$1').trim();
// Minificado seguro: solo comentarios de línea completa e indentación (no toca strings ni regex).
const minJs = (s) => s.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('//')).join('\n');

let html = read('index.html');
html = html.replace(/<link rel="stylesheet" href="([^"]+)">/, (_, f) => `<style>${minCss(read(f))}</style>`);
html = html.replace(/<script src="([^"]+)"><\/script>\s*/g, (_, f) => `<script>${minJs(read(f))}</script>\n`);
html = html.replace(/>\s+</g, '><');
fs.writeFileSync(path.join(out, 'index.html'), html);
fs.copyFileSync(path.join(src, 'appinfo.json'), path.join(out, 'appinfo.json'));
// Locale JSON files are requested by i18n.js at startup, also in packaged IPKs.
fs.cpSync(path.join(src, 'locales'), path.join(out, 'locales'), { recursive: true });
fs.mkdirSync(path.join(out, 'js'), { recursive: true });
fs.copyFileSync(path.join(src, 'js', 'hls.light.min.js'), path.join(out, 'js', 'hls.light.min.js'));

// --- Iconos PNG (docs/icon.png es una copia de largeIcon.png) ---
const table = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
};
// Bocadillo propio, de esquinas achaflanadas y borde uniforme, con un triángulo de play dentro (rejilla de 24 × 24).
const BG = [0x6d, 0x3b, 0xef], FG = [255, 255, 255];
const OUTER = [[5, 1], [19, 1], [23, 5], [23, 15], [19, 19], [12, 19], [7, 24], [7, 19], [5, 19], [1, 15], [1, 5]];
const INNER = [[6, 3.4], [18, 3.4], [20.6, 6], [20.6, 14], [18, 16.6], [6, 16.6], [3.4, 14], [3.4, 6]];
const PLAY = [[9.3, 5.8], [16.3, 10], [9.3, 14.2]];
const inPoly = (poly, x, y) => poly.reduce((c, [x1, y1], i) => {
  const [x2, y2] = poly[(i + 1) % poly.length];
  return (y1 > y) !== (y2 > y) && x < (x2 - x1) * (y - y1) / (y2 - y1) + x1 ? !c : c;
}, false);
function png(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size), SS = 4, scale = 24 / (size * 0.62), off = size * 0.19;   // SS: muestras por lado (bordes suaves)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let hit = 0;
      for (let s = 0; s < SS * SS; s++) {
        const px = (x + (s % SS + 0.5) / SS - off) * scale, py = (y + (Math.floor(s / SS) + 0.5) / SS - off) * scale;
        if ((inPoly(OUTER, px, py) && !inPoly(INNER, px, py)) || inPoly(PLAY, px, py)) hit++;
      }
      const a = hit / (SS * SS), o = y * (size * 4 + 1) + 1 + x * 4;
      for (let k = 0; k < 3; k++) raw[o + k] = Math.round(BG[k] + (FG[k] - BG[k]) * a);
      raw[o + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
fs.writeFileSync(path.join(out, 'icon.png'), png(80));
fs.writeFileSync(path.join(out, 'largeIcon.png'), png(130));

const kb = (f) => (fs.statSync(path.join(out, f)).size / 1024).toFixed(1) + ' KB';
console.log(clientId ? 'Client ID personalizado (los puntos automáticos solo funcionan con el de la app de TV)' : 'Client ID por defecto (app de TV de Twitch)');
console.log(`dist/index.html ${kb('index.html')} · js/hls.light.min.js ${kb('js/hls.light.min.js')} · icon ${kb('icon.png')} · largeIcon ${kb('largeIcon.png')}`);
