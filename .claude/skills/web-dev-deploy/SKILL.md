---
name: web-dev-deploy
description: Despliega y prueba la app Twitch Lite en el PC (Edge + CDP), sin TV real ni emulador webOS. Úsala para probar reproducción de directos, bloqueo de anuncios, latencia, fallos de red o cualquier cambio de UI/JS antes de ir a la TV.
---

# Desplegar y probar en el PC (sin TV ni emulador)

El emulador de webOS no funciona en esta máquina (Hyper-V) y la TV (tv39) es lenta de usar. Casi todo se puede verificar en Edge
sobre los directos reales de Twitch.

## 1. Tests (siempre primero)
```
npm test        # node tools/test.mjs: jsdom + fetch simulado, flujos de UI, adblock, latencia, historial...
```
Si cambias lógica, añade el test en `tools/test.mjs` (el `Date.now` de la página es `w.Date.now`, no el de Node).

## 2. Build y arnés web
```
npm run build
node tools/web-harness.mjs <canal|-> [segundos=90] [puertoCDP=9333]
```
- Sirve `dist/` por HTTP local y abre Edge (headless por defecto) con depuración remota. Las llamadas a `gql.twitch.tv` y
  `*.ttvnw.net` las intercepta CDP (`Fetch.enable`) y las hace Node con CORS abierto: **`--disable-web-security` NO basta en Edge headless**.
- Con canal: abre `Player.open({type:'stream',login})` y vuelca trazas por stdout (y en `run_<canal>.log`):
  `ST` (estado del `<video>` cada 2 s: t, paused, rs, sk = final de seekable, buf), `FETCH`/`PL`/`FPL` (listas; `L`=emisión, `A`=anuncio),
  `XSEG`/`XERR` (segmentos), `BK-REQ`/`BK-RES` (respaldo `picture-by-picture`), `HLSJS-GETS` (lo que recibe hls.js), `LEAK`, `GQL-PBP`, `REJ`, `EXC`.
- Canal `-`: solo carga la app. Con `HEADED=1` queda una ventana para probar a mano (con teclas del PC; las del mando son flechas/Enter/Esc).
- Variables: `DIST` (otra carpeta, p. ej. una copia con una constante cambiada para comparar antes/después), `FAIL=0.3` (30 % de listas de medios
  fallan: prueba de fallos de red), `EDGE` (ruta de msedge), `TRACE=0` (sin trazas de red).

## 3. Elegir canal y leer resultados
- Canales grandes: `node -e` con GQL `{streams(first:8){edges{node{broadcaster{login}viewersCount}}}}` (Client-ID web de `api.js`).
- Cada sesión anónima nueva recibe un pre-roll (~28 s `Amazon|…`), así que abrir un canal ya prueba el bloqueo de anuncios; los mid-roll son aleatorios.
- Resumen rápido de un log: `grep -c LEAK`, `grep 'BK-RES.*EMPTY'`, `grep HLSJS-GETS | grep -c A` (anuncios entregados a hls.js, debe ser 0),
  `grep -c 'FETCH.*usher'` (>2 = recargas del flujo por atasco), `sk - t` en `ST` (latencia aproximada).
- **Máximo ~3 instancias en paralelo** (puertos CDP distintos): con 8 el proxy de Node se satura y salen atascos falsos.
- Las excepciones `Uncaught (in promise)` desde `window.fetch` con `FAIL` son del propio arnés (traza de peticiones que hacemos fallar).

## Límites (verificar después en la TV tv39 si importa)
Edge no reproduce las rarezas de webOS 6.5: `playbackRate` ignorado, microcorte `waiting` en cualquier salto de `currentTime`, CPU lenta,
H.264 de la TV. Medidas de latencia/atascos finas y todo lo de `webos-native-hls-seek-quirk` hay que confirmarlo en la TV
(ver la memoria `tv39-test-device`). Ver también `adblock-web-test-harness` en la memoria.
