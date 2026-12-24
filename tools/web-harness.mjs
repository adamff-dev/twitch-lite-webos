// Despliegue de desarrollo en el PC (sin TV ni emulador): sirve dist/ por HTTP y lo abre en Edge con depuración remota (CDP).
// Edge no deja llamar a gql.twitch.tv / *.ttvnw.net desde otro origen (--disable-web-security no basta en headless), así que
// Fetch.enable intercepta esas peticiones, las hace Node y responde con CORS abierto.
//
//   npm run build && node tools/web-harness.mjs <canal|-> [segundos=90] [puertoCDP=9333]
//   canal "-"  : solo abre la app (sin reproducir); con HEADED=1 queda una ventana para probar a mano.
// Variables: NET=<kbps>,<latencia ms> (red limitada: ancho de banda compartido por todas las descargas + latencia por petición;
//   se aplica en el proxy porque Fetch.fulfillRequest se salta Network.emulateNetworkConditions), CPU=<n> (Emulation.setCPUThrottlingRate:
//   n veces más lenta, p. ej. 4 para una TV modesta), SUMMARY=1 (al final, resumen de atascos). DIST (carpeta a servir, por defecto dist/), FAIL (0-1: probabilidad de hacer fallar listas de medios, para probar
//   fallos de red), HEADED=1 (ventana visible), EDGE (ruta de msedge.exe), TRACE=0 (sin trazas de listas/segmentos).
// Trazas por stdout: ST (estado del <video> cada 2 s), FETCH/PL/FPL (listas), XSEG/XERR (segmentos), BK-REQ/BK-RES (respaldo de
// anuncios), HLSJS-GETS (lo que recibe hls.js: L = emisión, A = anuncio), LEAK, GQL-PBP, REJ, EXC. Se guarda también en run_<canal>.log.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const login = process.argv[2] || '-', secs = +process.argv[3] || 90, port = +process.argv[4] || 9333;
const dist = path.resolve(process.env.DIST || path.join(root, 'dist'));
const edgePath = process.env.EDGE || ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe']
  .find((p) => fs.existsSync(p));
if (!edgePath) throw new Error('No se encontró msedge.exe (variable EDGE)');
if (!fs.existsSync(path.join(dist, 'index.html'))) throw new Error('Falta ' + dist + '/index.html: ejecuta npm run build');

const MIME = { '.js': 'text/javascript', '.html': 'text/html', '.json': 'application/json', '.png': 'image/png' };
const srv = http.createServer((q, s) => {
  let p = q.url.split('?')[0]; if (p === '/') p = '/index.html';
  const f = path.join(dist, p);
  if (!f.startsWith(dist) || !fs.existsSync(f)) { s.statusCode = 404; return s.end(); }
  s.setHeader('Content-Type', MIME[path.extname(f)] || 'application/octet-stream');
  s.end(fs.readFileSync(f));
}).listen(0);
const httpPort = srv.address().port;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'webharness-'));
const edge = spawn(edgePath, [process.env.HEADED ? '' : '--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + profile,
  '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--no-first-run', 'about:blank'].filter(Boolean), { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 3000));
const tab = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page');
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise((r) => { ws.onopen = r; });

let nextId = 0; const pending = {};
const send = (method, params = {}) => new Promise((r) => { const id = ++nextId; pending[id] = r; ws.send(JSON.stringify({ id, method, params })); });
const out = [];
const [NET_KBPS, NET_LAT] = (process.env.NET || '').split(',').map(Number);
let linkFree = 0;   // instante en que el enlace simulado queda libre (las descargas comparten el ancho de banda)
async function throttle(bytes) {
  if (!NET_KBPS) return;
  const now = Date.now(), start = Math.max(now, linkFree), end = start + bytes * 8 / NET_KBPS;   // kbps = bits/ms
  linkFree = end;
  await new Promise((r) => setTimeout(r, Math.max(0, end - now) + (NET_LAT || 0)));
}
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
const hdrs = (o) => Object.entries(o).map(([name, value]) => ({ name, value }));

async function proxy(m) {
  const q = m.params.request, requestId = m.params.requestId;
  try {
    if (process.env.FAIL && /playlist\.ttvnw\.net\/v1\/playlist/.test(q.url) && Math.random() < +process.env.FAIL) {
      await send('Fetch.failRequest', { requestId, errorReason: 'Failed' }); return;
    }
    if (q.method === 'OPTIONS') { await send('Fetch.fulfillRequest', { requestId, responseCode: 204, responseHeaders: hdrs(CORS) }); return; }
    const r = await fetch(q.url, {
      method: q.method, body: q.hasPostData ? q.postData : undefined,
      headers: Object.fromEntries(Object.entries(q.headers).filter(([k]) => !/^(host|origin|referer|sec-|user-agent|content-length)/i.test(k)))
    });
    const body = Buffer.from(await r.arrayBuffer());
    if (/ttvnw\.net/.test(q.url)) await throttle(body.length);
    await send('Fetch.fulfillRequest', { requestId, responseCode: r.status, body: body.toString('base64'),
      responseHeaders: hdrs({ ...CORS, 'content-type': r.headers.get('content-type') || 'text/plain' }) });
  } catch (e) { await send('Fetch.failRequest', { requestId, errorReason: 'Failed' }); }
}

ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending[m.id]) pending[m.id](m.result);
  else if (m.method === 'Fetch.requestPaused') proxy(m);
  else if (m.method === 'Runtime.consoleAPICalled') {
    const t = m.params.args.map((a) => a.value ?? a.description).join(' ');
    out.push(t); console.log(t.slice(0, 400));
  } else if (m.method === 'Runtime.exceptionThrown') console.log('EXC', JSON.stringify(m.params.exceptionDetails).slice(0, 300));
};
await send('Runtime.enable');
await send('Page.enable');
if (process.env.CPU) await send('Emulation.setCPUThrottlingRate', { rate: +process.env.CPU });
await send('Fetch.enable', { patterns: [{ urlPattern: '*gql.twitch.tv*' }, { urlPattern: '*ttvnw.net*' }, { urlPattern: '*cloudfront.net*' }] });   // cloudfront: grabaciones (VOD)

// Código que se inyecta en la página (antes de sus scripts). Va como texto: usar String.fromCharCode(10) en vez de '\n'.
const trace = process.env.TRACE !== '0';
const inject = `(function () {
  var t0 = Date.now(), S = function () { return ((Date.now() - t0) / 1000).toFixed(1); };
  var NL = String.fromCharCode(10);
  var T = function (x) { return x.split(NL).filter(function (l) { return /^#EXTINF/.test(l); }).map(function (l) { return /,live/.test(l) ? 'L' : 'A'; }).join(''); };
  var seq = function (x) { return (/MEDIA-SEQUENCE:(\\d+)/.exec(x) || [])[1]; };
  window.addEventListener('unhandledrejection', function (e) { console.log('REJ', e.reason && e.reason.message); });
  if (${trace}) {
    var oo = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (m, u) {
      var self = this;
      this.addEventListener('error', function () { console.log('XERR', S(), String(u).slice(0, 90)); });
      this.addEventListener('loadend', function () { if (!/m3u8/.test(u)) console.log('XSEG', S(), self.status, String(u).slice(-40)); });
      this.addEventListener('load', function () { if (/\\.m3u8/.test(u) && /EXTINF/.test(this.responseText)) console.log('PL', S(), u.slice(-30), T(this.responseText), seq(this.responseText)); });
      return oo.apply(this, arguments);
    };
    var of = window.fetch;
    window.fetch = function (u) {
      var s = String(u), p = of.apply(this, arguments);
      if (/gql/.test(s) && arguments[1] && /picture/.test(String(arguments[1].body))) p.then(function (r) { return r.clone().text(); }).then(function (x) { console.log('GQL-PBP', S(), /"value"/.test(x) ? 'tok' : 'NOTOK'); }, function (e) { console.log('GQL-PBP-ERR', S(), String(e)); });
      if (/usher|\\.m3u8/.test(s)) console.log('FETCH', S(), s.slice(0, 70));
      if (/\\.m3u8/.test(s) && !/usher/.test(s)) p.then(function (r) { return r.clone().text(); }).then(function (x) { console.log('FPL', S(), s.slice(-25), T(x), seq(x)); }, function () {});
      return p;
    };
  }
  var sum = window.__sum = { waits: 0, stallMs: 0, longest: 0, firstPlay: 0, heights: {}, lat: [], ev: [] }, wAt = 0;
  document.addEventListener('DOMContentLoaded', function () {
    var v = document.querySelector('video');
    v.addEventListener('waiting', function () {
      if (!sum.firstPlay) return;
      sum.waits++; wAt = Date.now();
      var b = v.buffered, ahead = 0; for (var i = 0; i < b.length; i++) if (b.start(i) <= v.currentTime + 0.5 && b.end(i) >= v.currentTime) ahead = b.end(i) - v.currentTime;
      sum.ev.push({ t: +((Date.now() - t0) / 1000).toFixed(1), ahead: +ahead.toFixed(1), h: v.videoHeight, sinceBk: window.__lastBk ? +((Date.now() - window.__lastBk) / 1000).toFixed(1) : null });
    });
    v.addEventListener('playing', function () {
      if (!sum.firstPlay) sum.firstPlay = Date.now() - t0;
      if (wAt) { var d = Date.now() - wAt; sum.stallMs += d; if (d > sum.longest) sum.longest = d; wAt = 0; }
    });
    setInterval(function () {
      if (v.paused || !v.videoHeight || !sum.firstPlay) return;
      sum.heights[v.videoHeight] = (sum.heights[v.videoHeight] || 0) + 1;
      var sk = v.seekable.length ? v.seekable.end(v.seekable.length - 1) : 0; if (sk) sum.lat.push(sk - v.currentTime);
    }, 1000);
  });
  window.__go = function (login) {
    if (window.Adblock) {   // registra lo que recibe hls.js, las peticiones al respaldo y las fugas
      var os = Adblock.start;
      Adblock.start = function (url, ok, fail, opts) {
        var ob = opts.backup, ol = opts.onLeak;
        opts.backup = function (done) { window.__lastBk = Date.now(); console.log('BK-REQ', S()); ob(function (c) { console.log('BK-RES', S(), c ? T(c) : 'EMPTY'); done(c); }); };
        opts.onLeak = function () { console.log('LEAK', S()); if (ol) ol(); };
        return os(url, function (H, L) {
          var P = L.pLoader;
          function W(c) { P.call(this, c); }
          W.prototype = Object.create(P.prototype);
          W.prototype.load = function (ctx, cfg, cb) {
            var cb2 = Object.assign({}, cb);
            cb2.onSuccess = function (r, st, c, x) { if (typeof r.data === 'string' && r.data.indexOf('EXTINF') > 0) console.log('HLSJS-GETS', S(), T(r.data), seq(r.data)); cb.onSuccess(r, st, c, x); };
            P.prototype.load.call(this, ctx, cfg, cb2);
          };
          L.pLoader = W; ok(H, L);
        }, fail, opts);
      };
    }
    if (!login) return;
    Player.open({ type: 'stream', login: login, title: 't', id: '1' }, function () {});
    setInterval(function () {
      var v = document.querySelector('video'); if (!v) return;
      var sk = v.seekable.length ? v.seekable.end(v.seekable.length - 1) : 0, b = v.buffered.length ? v.buffered.end(v.buffered.length - 1) : 0;
      console.log('ST', S(), 't=' + v.currentTime.toFixed(1), 'paused=' + v.paused, 'muted=' + v.muted, 'rs=' + v.readyState, 'sk=' + sk.toFixed(1), 'buf=' + b.toFixed(1), document.getElementById('pmsg').textContent || '');
    }, 2000);
  };
})();`;
await send('Page.addScriptToEvaluateOnNewDocument', { source: inject });
await send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/` });
await new Promise((r) => setTimeout(r, 3000));
await send('Runtime.evaluate', { expression: `window.__go(${login === '-' ? 'null' : JSON.stringify(login)})` });
await new Promise((r) => setTimeout(r, secs * 1000));
if (process.env.SUMMARY) {
  const r = await send('Runtime.evaluate', { expression: 'JSON.stringify(window.__sum)', returnByValue: true });
  const m = JSON.parse(r.result.value), l = m.lat.sort((a, b) => a - b);
  console.log('SUMMARY ' + JSON.stringify({ login, net: process.env.NET || 'libre', cpu: process.env.CPU || 1, firstPlayMs: m.firstPlay, waits: m.waits,
    stallS: +(m.stallMs / 1000).toFixed(1), longestS: +(m.longest / 1000).toFixed(1), heights: m.heights,
    events: m.ev, latMedS: l.length ? +l[l.length >> 1].toFixed(1) : null, latMaxS: l.length ? +l[l.length - 1].toFixed(1) : null }));
}
fs.writeFileSync(`run_${login}.log`, out.join('\n'));
edge.kill(); srv.close(); process.exit();
