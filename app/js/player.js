/* Reproductor: <video> nativo de webOS (HLS por hardware). Los VODs con audio silenciado usan hls.js bajo demanda.
   Todo se maneja con botones del panel inferior: las flechas mueven el foco, OK activa (◀ 10 s, pausa, 10 s ▶,
   calidad, chat, salir) y en un VOD la barra de progreso también se enfoca para saltar (◀ ▶, acelerado).
   Con el panel oculto, OK pausa y cualquier flecha lo muestra. Atrás sale; las teclas multimedia siguen valiendo. */
(function (w) {
  'use strict';
  var $ = function (i) { return document.getElementById(i); };
  var el = $('player'), v = $('v'), ovl = $('ovl'), qm = $('qmenu'), pm = $('pmsg'), bar = $('obar'), fill = $('ofill'),
    tm = $('otime'), toast = $('ptoast'), st = $('pstate'), ctl = $('octl'), bPause = $('bpause');
  var cur = bPause;          // elemento enfocado del panel: un botón .pb o la barra de progreso (VOD)
  var lastMove = 0;
  var isOpen = false, item = null, quals = [], qi = 0, mi = 0, menu = false, isVod = false;
  var hideT = 0, retried = false, loadId = 0, onClose = null, toastT = 0;
  var seekTarget = null, seekFrom = 0, seekStreak = 0, seekLast = 0, seekT = 0;
  var resumeAt = 0;          // posición a recuperar al cambiar de calidad o reintentar un VOD
  var pausedAt = 0;          // instante en que se pausó un directo (0 = no hay pausa pendiente de reanudar)
  var LIVE_SKIP_MS = 2000;   // pausa de un directo más larga que esto: al reanudar se salta al borde en vivo
  var LIVE_RELOAD_MS = 30000; // pausa tan larga que la lista HLS ya ha caducado: al reanudar se recarga el flujo
  var LIVE_SYNC_MIN = 4;     // s por detrás del final de la lista (con la primera precarga) a los que arranca un directo por hls.js, como mínimo
  var LIVE_SYNC_MAX = 10;    // y como máximo (tiene que quedar por debajo de LIVE_MAX)
  var LIVE_MAX = 20;         // s: más atrás que esto, hls.js salta de nuevo al objetivo
  var liveSyncNow = LIVE_SYNC_MIN;   // objetivo actual: según la duración del segmento del canal (ver onSegDur)
  // Objetivo adaptativo: cada atasco por falta de datos (conexión lenta) sube el objetivo 1 s (hasta LIVE_EXTRA_MAX) y cada
  // LIVE_CALM_MS sin atascos lo baja 0,5 s (hasta LIVE_EXTRA_MIN: el valor base medido en la TV; por debajo, 3 s con segmentos de 2 s, atascaba). Se recuerda entre sesiones ('llx').
  var LIVE_EXTRA_MIN = 0, LIVE_EXTRA_MAX = 4, LIVE_CALM_MS = 60000, LIVE_GRACE_MS = 15000;
  var lastSeekAt = 0, liveExtra = 0, liveBase = LIVE_SYNC_MIN, liveAdjAt = 0, liveStartAt = 0, backupUsedAt = 0;
  var LIVE_DRIFT = 4;        // s de deriva sobre el objetivo: con más vídeo descargado por delante se salta dentro del búfer (cada salto recupera ≥ 4 s)
  var ADS_EVERY = 1000;      // ms entre lecturas de la lista de medios para ver anuncios nuevos
  var AD_LEAD = 2;           // s de antelación con que se silencia: el anuncio llega a la lista ~2-3 s antes de sonar
  var AD_TAIL = 2;           // s que sigue en silencio tras acabar el anuncio (la posición estimada no es exacta)
  var badQ = {};           // calidades que han fallado en esta sesión (algunos VODs no tienen todas)
  var STEPS = [10, 10, 30, 30, 60, 60, 120, 120, 300];     // segundos por pulsación según la racha de pulsaciones rápidas
  var hls = null, hlsStarting = false, unmuteFailed = false, hlsErrs = 0;

  function say(t) { pm.textContent = t || ''; pm.hidden = !t; }
  function store(k, val) {
    try { if (val === undefined) return localStorage.getItem(k); localStorage.setItem(k, val); } catch (e) {}
  }
  function fmtN(n) { return I18n.thousands(n); }
  function fmt(n) { return I18n.compact(n); }
  function two(n) { return n < 10 ? '0' + n : String(n); }
  function hms(s) {
    s = Math.max(0, Math.floor(s || 0));
    var h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
    return (h ? h + ':' + two(m) : m) + ':' + two(s % 60);
  }
  function duration() { return v.duration > 0 && isFinite(v.duration) ? v.duration : (item && item.duration) || 0; }

  /* ---------- botones del panel ---------- */
  function btns() { return Array.prototype.filter.call(ctl.querySelectorAll('.pb'), function (b) { return !b.hidden; }); }
  function setFoc(e) {
    cur.classList.remove('foc');
    cur = e;
    cur.classList.add('foc');
  }
  function focusDefault() { setFoc(bPause); }
  function labels() {
    bPause.textContent = I18n.t(v.paused && v.getAttribute('src') ? 'player.btnPlay' : 'player.btnPause');
    $('bqual').textContent = I18n.t('player.btnQuality') + (quals[qi] ? ' · ' + quals[qi].name : '');
    $('bchat').textContent = I18n.t('player.btnChat');
    $('bchat').classList[Chat.isOn() ? 'add' : 'remove']('act');
    $('bclose').textContent = I18n.t('player.btnExit');
  }

  /* ---------- avisos (puntos, chat...) ---------- */
  function flash(t, ms) {
    toast.textContent = t;
    toast.hidden = false;
    clearTimeout(toastT);
    toastT = setTimeout(function () { toast.hidden = true; }, ms || 3000);
  }
  function claimed(earned, total) { flash(I18n.t('player.points', { n: fmtN(earned) }) + (total ? ' · ' + fmtN(total) : ''), 8000); }
  function startPoints() { if (isOpen && !isVod && item) Points.start(item.login, claimed, function () { return !v.paused && !v.ended && !document.hidden; }); }

  /* ---------- seguir el canal y datos del directo ---------- */
  var follow = Follow.control($('bfollow'), flash);
  var LIVE_INFO_MS = 60000, liveInfoT = 0;    // cada cuánto se piden los espectadores (y el título y la categoría) del directo
  function liveInfoTick() {
    var it = item;
    if (!isOpen || isVod || !it) return;
    Api.liveInfo(it.login).then(function (s) {
      if (!s || item !== it) return;              // sin emisión: se deja lo último que se supo
      it.viewers = s.viewers; it.title = s.title; it.game = s.game;
      info();
    }, function () {});
  }
  function stopLiveInfo() { clearInterval(liveInfoT); liveInfoT = 0; }
  function startLiveInfo() {
    stopLiveInfo();
    if (isVod) return;
    liveInfoT = setInterval(liveInfoTick, LIVE_INFO_MS);
    liveInfoTick();                               // ya: la lista desde la que se abrió puede ser antigua (y un aviso no trae la cifra)
  }

  /* ---------- chat ---------- */
  // Esquina, tamaño, letra y opacidad del chat según los ajustes; el panel y los avisos se apartan del chat.
  function layoutChat() {
    var c = Settings.chat(), s = $('chat').style, right = c.pos.charAt(1) === 'r', on = el.classList.contains('chat');
    s.width = c.w + 'vw'; s.height = c.h + '%';
    s.top = c.pos.charAt(0) === 't' ? '0' : 'auto'; s.bottom = c.pos.charAt(0) === 'b' ? '0' : 'auto';
    s.left = right ? 'auto' : '0'; s.right = right ? '0' : 'auto';
    s.fontSize = c.fs + 'vw';
    s.background = 'rgba(14,14,16,' + c.op / 100 + ')';
    var off = Math.min(c.w, 70);                          // con el chat muy ancho, el panel de controles se queda a la vista
    ovl.style.left = on && !right ? off + 'vw' : '';
    ovl.style.right = on && right ? off + 'vw' : '';
    qm.style.right = toast.style.right = on && right ? (off + 3) + 'vw' : '';
  }
  function applyChat() { el.classList[Chat.isOn() && isOpen ? 'add' : 'remove']('chat'); layoutChat(); }
  // Directo: chat en vivo (IRC). VOD: el chat de la emisión original, sincronizado con la posición del vídeo.
  function attachChat() {
    if (isVod) Chat.attachVod(item.id, function () { return v.currentTime; }, item.login);
    else Chat.attach(item.login);
  }
  function startChat() { if (isOpen && item) attachChat(); applyChat(); }
  function toggleChat() {
    var on = Chat.toggle();
    if (on) attachChat();
    applyChat();
    flash(I18n.t(on ? 'player.chatOn' : 'player.chatOff'), 1500);
    labels();
  }

  /* ---------- barra, estado y overlay ---------- */
  function renderState() {
    var t = '';
    if (seekTarget !== null) {
      var d = seekTarget - seekFrom;
      t = (d >= 0 ? '▶▶ +' : '◀◀ −') + hms(Math.abs(d)) + '   →   ' + hms(seekTarget);
    } else if (v.paused && v.getAttribute('src')) t = I18n.t('player.paused');
    st.textContent = t;
    st.hidden = !t;
    labels();
  }
  function updTime() {
    if (!isVod || ovl.hidden) return;
    var d = duration(), cur = seekTarget !== null ? seekTarget : v.currentTime;
    tm.textContent = hms(cur) + ' / ' + hms(d);
    fill.style.width = (d ? Math.min(100, cur / d * 100) : 0) + '%';
  }
  function showOvl() {
    ovl.hidden = false;
    updTime();
    clearTimeout(hideT);
    hideT = setTimeout(function () { if (!menu && !v.paused) ovl.hidden = true; }, Settings.hideMs());
  }

  function stopMedia() {
    try { v.pause(); } catch (e) {}
    v.removeAttribute('src');
    v.load();                 // libera el decoder
  }
  function stopHls() {
    hlsStarting = false;
    adblockHls = false;
    clearInterval(backupT); backupT = 0;
    var old = hls;
    hls = null;
    if (old) { try { old.destroy(); } catch (e) {} }
  }
  function stop() { stallStop(); stopHls(); stopMedia(); }

  function info() {
    var parts = [];
    if (isVod) {
      $('oname').textContent = item.title;
      parts.push(item.name);
      if (item.date) parts.push(item.date);
    } else {
      $('oname').textContent = item.name + (item.game ? ' · ' + item.game : '');
      if (item.title) parts.push(item.title);
      parts.push(I18n.t('card.viewers', { n: fmt(item.viewers) }));
    }
    if (quals[qi]) parts.push(quals[qi].name);
    $('oinfo').textContent = parts.join(' — ');
    bar.hidden = tm.hidden = !isVod;
    $('bback').hidden = $('bfwd').hidden = !isVod;       // saltar: solo VOD
    if (cur.hidden) focusDefault();
    $('ohint').textContent = I18n.t(isVod ? 'player.hintVod' : 'player.hintLive');
    labels();
  }

  /* ---------- carga ---------- */
  // Al cambiar el flujo (calidad, reintento) la lista HLS nueva empieza en 0: se vuelve a la posición guardada
  // en cuanto el reproductor conoce la duración (loadedmetadata; canplay de respaldo).
  // El reproductor nativo de webOS en loadedmetadata aún da duration=Infinity y descarta el salto (currentTime se queda en 0):
  // resumeAt solo se borra cuando currentTime confirma que el salto se aplicó; si no, se reintenta en los siguientes eventos
  // del vídeo (durationchange, canplay, playing...). Mientras esté pendiente savePos no guarda, así que un salto perdido no
  // pisa la posición buena con un 0.
  var resumeTry = 0, RESUME_TRIES = 6;
  function applyResume() {
    if (!resumeAt) return;
    var t = resumeAt;
    if (resumeTry++ >= RESUME_TRIES) { resumeAt = 0; return; }       // no hay manera: se reproduce desde donde esté
    try { v.currentTime = t; } catch (e) {}
    if (v.currentTime >= t - 3) resumeAt = 0;                        // el reproductor aceptó el salto
    updTime();
  }

  /* ---------- anuncios (directos) ----------
     Cada pocos segundos se lee la lista de medios y, si el tramo que suena es un anuncio, se silencia el audio
     hasta que termina (solo silencia: el anuncio se sigue viendo). Ver ads.js. */
  // Seguros para no dejar el audio mudo por error: tope de AD_MAX_MS seguidos y se suelta tras AD_FAILS lecturas fallidas.
  var adT = 0, adOn = false, adWasMuted = false, adSince = 0, adFails = 0, adBlock = false;
  var AD_MAX_MS = 180000, AD_FAILS = 3;
  var adblockHls = false, adLeakAt = 0, adHoldAt = 0, bkS = {}, backupT = 0;
  var rec = null, recAt = 0, recOn = false, recSince = 0, REC_TTL = 300000, REC_RETRY = 60000;   // grabación en curso (ver switchRecording)
  var REC_SYNC = 12, REC_COOLDOWN = 15000, recLeftAt = 0, REC_MIN = 10000;   // segundos tras el final (segmentos de 10 s); espera antes de volver a entrar
  var userPaused = false;   // pausa pedida por el usuario (v.paused también es true mientras carga un flujo nuevo)
  var hevcAdQi = 0;   // calidad HEVC elegida antes de pasar temporalmente a H.264 por un anuncio (0: ninguna)
  var openedAt = 0, PREROLL_MS = 15000;   // el anuncio de arranque (casi en cada apertura) se bloquea sin aviso
  var BACKUP_WARM = 8000, AD_HOLD_MS = 12000;
  function setAd(on) {
    if (on === adOn) return;
    adOn = on;
    if (on) { adWasMuted = v.muted; adSince = Date.now(); v.muted = true; flash(I18n.t('player.adMuted'), 4000); }
    else v.muted = adWasMuted;
  }
  // Vídeo H.264: ni HEVC/AV1 ni solo audio (sin CODECS se supone H.264).
  function isH264(q) { return !q.hevc && !(q.codecs && q.codecs.indexOf('avc1') < 0); }
  // Primera calidad H.264 (hls.js no cambia de códec a mitad).
  function firstH264() {
    for (var i = 1; i < quals.length; i++) if (isH264(quals[i])) return quals[i].url;
    return '';
  }
  function hasHevc() {
    for (var i = 1; i < quals.length; i++) if (quals[i].hevc || quals[i].hevcTwin) return true;
    return false;
  }
  // URL para hls.js. En Auto con variantes HEVC/AV1 se carga la maestra de masterBlob(); la primera H.264 es el respaldo si no se puede.
  function hlsSource() {
    if (!quals[qi]) return '';
    return qi === 0 && hasHevc() ? (firstH264() || quals[0].url) : quals[qi].url;
  }
  // Lista maestra propia (blob) para hls.js, cuando la de Twitch no sirve:
  // - Auto en un canal con variantes HEVC/AV1: solo las de vídeo H.264, para que siga adaptándose sin cambiar de códec.
  // - Auto en directo con bloqueo de anuncios: pedir la maestra de Twitch abre otra sesión, con su propio anuncio, distinta de la
  //   que vigila adTick (adUrl); con las variantes que ya se tienen, lo reproducido y lo vigilado son la misma.
  // - Calidad HEVC/AV1: hls.js solo conoce el códec por la maestra (con una lista de medios suelta supone H.264 y falla).
  function masterBlob() {
    var q = quals[qi], list = [], t = '#EXTM3U\n', i;
    if (qi === 0 && (hasHevc() || (!isVod && Settings.get('adblock') === 'on'))) {
      for (i = 1; i < quals.length; i++) if (isH264(quals[i])) list.push(quals[i]);
    } else if (q && q.hevc && q.codecs) list = [q];
    if (!list.length || !w.Blob || !w.URL || !URL.createObjectURL) return '';
    for (i = 0; i < list.length; i++) {
      q = list[i];
      t += '#EXT-X-STREAM-INF:BANDWIDTH=' + (q.bw || 8000000) + (q.res ? ',RESOLUTION=' + q.res : '') +
        (q.codecs ? ',CODECS="' + q.codecs + '"' : '') + '\n' + q.url + '\n';
    }
    try { return URL.createObjectURL(new Blob([t], { type: 'application/vnd.apple.mpegurl' })); } catch (e) { return ''; }
  }
  function adUrl() { return qi > 0 ? quals[qi].url : (quals.length > 1 ? firstH264() || quals[1].url : ''); }
  function bestH264Index() {
    var best = 0, bw = -1;
    for (var i = 1; i < quals.length; i++) if (isH264(quals[i])) {
      var b = parseInt(quals[i].bw, 10) || 0;
      if (b > bw) { bw = b; best = i; }
    }
    return best;
  }
  // HEVC/AV1 a 1440p no puede mezclarse con el respaldo H.264 en el mismo SourceBuffer: si empieza un anuncio se pasa temporalmente
  // a la mejor calidad H.264 (donde sí funciona el respaldo) y adTick vuelve a la calidad HEVC original cuando la lista ya está limpia.
  function switchHevcAd() {
    if (!adblockHls || isVod || userPaused || !quals[qi] || !quals[qi].hevc) return false;   // en pausa no: reanudaría solo
    var hi = bestH264Index();
    if (!hi) return false;
    if (!hevcAdQi) hevcAdQi = qi;
    qi = hi;
    play();
    return true;
  }
  // Ningún respaldo limpio: se pasa a la grabación en curso del mismo directo (sin anuncios, unos segundos por detrás) y adTick
  // vuelve al directo cuando su lista queda limpia. No todos los canales la publican.
  function recUrl() {
    var name = quals[qi] ? quals[qi].name : '', best = '', bw = -1, i;
    for (i = 0; rec && i < rec.length; i++) {
      if (!isH264(rec[i])) continue;
      if (rec[i].name === name) return rec[i].url;
      var b = parseInt(rec[i].bw, 10) || 0;
      if (b > bw) { bw = b; best = rec[i].url; }
    }
    return best;
  }
  function loadRecording() {
    if (isVod || !item || Date.now() - recAt < (rec ? REC_TTL : REC_RETRY)) return;
    var login = item.login;
    recAt = Date.now();
    Api.recording(login).then(function (vars) { if (item && item.login === login) rec = vars; }, function () {});
  }
  function switchRecording() {
    var url = recUrl(), id = loadId, Hls = w.Hls;
    if (!isOpen || !adblockHls || isVod || userPaused || !url || !Hls || Date.now() - recLeftAt < REC_COOLDOWN) return false;
    stopHls();
    stopMedia();
    recOn = true; recSince = Date.now(); adFails = 0; setAd(false);
    var inst = new Hls({ enableWorker: true, liveSyncDuration: REC_SYNC, maxBufferLength: 30, maxBufferSize: 30 * 1000 * 1000 });
    hls = inst;
    inst.on(Hls.Events.ERROR, function (ev, data) {
      if (!data || !data.fatal || hls !== inst) return;
      rec = null; recAt = Date.now();                  // no sirve: de vuelta al directo y no se reintenta enseguida
      if (!userPaused) leaveRecording(true);           // en pausa no: arrancaría solo
    });
    inst.on(Hls.Events.MANIFEST_PARSED, function () {
      if (hls !== inst || id !== loadId || userPaused) return;
      var p = v.play(); if (p && p.catch) p.catch(function () {});
    });
    inst.attachMedia(v);
    inst.loadSource(url);
    if (Date.now() - openedAt >= PREROLL_MS) flash(I18n.t('player.adblockOn'), 3000);
    return true;
  }
  function leaveRecording(failed) {
    recOn = false; recLeftAt = Date.now();
    if (hevcAdQi && !failed) { qi = hevcAdQi; hevcAdQi = 0; }
    stopHls();
    stopMedia();
    play();
  }
  function adLag() {                                      // segundos que el vídeo va por detrás del borde de la lista
    try { var r = v.seekable; if (r && r.length) return Math.max(0, r.end(r.length - 1) - v.currentTime); } catch (e) {}
    return 8;
  }
  function adTick() {
    var u = adUrl(), id = loadId;
    if (!isOpen || isVod || !u || v.paused) return;
    Api.text(u).then(function (t) {
      if (id !== loadId || !isOpen || userPaused) return;
      adFails = 0;
      if (recOn) {
        if (w.Adblock && ((Date.now() - recSince >= REC_MIN && !Adblock.needsBackup(t) && !Adblock.onlyAds(t)) || Date.now() - recSince > AD_MAX_MS)) leaveRecording();
        return;
      }
      if (hevcAdQi && w.Adblock && !Adblock.needsBackup(t) && !Adblock.onlyAds(t)) {
        var back = hevcAdQi; hevcAdQi = 0; qi = back;
        play();                                               // el anuncio acabó: vuelve a la calidad HEVC elegida
        return;
      }
      if (adblockHls && w.Adblock) t = Adblock.lowLatency(t);   // la lista tal como la ve hls.js (con la precarga): mismo borde que seekable
      var ad = Ads.playingAd(t, adLag(), AD_LEAD, AD_TAIL);
      if (adblockHls) ad = ad && Date.now() - adLeakAt < 10000;   // bloqueando: solo se silencia si un anuncio se cuela
      if (!ad) adBlock = false;
      else if (adOn && Date.now() - adSince > AD_MAX_MS) { adBlock = true; ad = false; }   // un anuncio no dura tanto: algo va mal
      setAd(ad && !adBlock);
    }, function (e) {
      if (id !== loadId || ++adFails < AD_FAILS) return;
      setAd(false);                                        // sin poder leer la lista no se sigue en mudo
      // en la grabación solo se recarga si la lista del directo ya no existe (no se sabría cuándo volver); un corte de red se aguanta
      if (recOn && !userPaused && /^HTTP 4/.test(e && e.message)) load();
    });
  }
  function startAds() { if (!isVod && !adT) { adT = setInterval(adTick, ADS_EVERY); adTick(); } }     // primera lectura ya: un pre-roll no se cuela
  function stopAds() { clearInterval(adT); adT = 0; adFails = 0; adBlock = false; setAd(false); }

  // Posición del VOD: se guarda cada 15 s, al pausar, al salir y al pasar a segundo plano (ver resume.js).
  function savePos(force) {
    if (isVod && item && isOpen && v.getAttribute('src') && !resumeAt) Resume.save(item.id, v.currentTime, duration(), force);
  }

  function probeUrl() {
    return qi > 0 ? quals[qi].url : (quals.length > 1 ? firstH264() || quals[1].url : (quals[0] ? quals[0].url : ''));
  }

  function hlsFail() {
    if (!hls) return;
    unmuteFailed = true;
    keepPosition();
    var wasAdblock = adblockHls;
    stopHls();
    if (hevcAdQi) { qi = hevcAdQi; hevcAdQi = 0; }
    flash(I18n.t(wasAdblock ? 'player.adblockFailed' : 'player.unmuteFailed'), 4000);
    play();
  }

  // Carga hls.js bajo demanda y reproduce el VOD por MSE para pedir los segmentos sin "-muted".
  function startHls(id) {
    if (!isOpen || id !== loadId || hlsStarting || unmuteFailed || !w.Unmute) return;
    if (hls) { keepPosition(); stopHls(); }
    var source = hlsSource();
    if (!source) return;
    hlsStarting = true;
    hlsErrs = 0;
    flash(I18n.t('player.unmuteOn'), 3000);
    w.Unmute.start(source, function (Hls, L) {
      if (!isOpen || id !== loadId || !hlsStarting) { hlsStarting = false; return; }
      hlsStarting = false;
      var wasPlaying = !v.paused;
      keepPosition();
      stopMedia();
      var inst = new Hls({
        pLoader: L.pLoader, fLoader: L.fLoader, enableWorker: true,
        maxBufferLength: 30, maxMaxBufferLength: 60, maxBufferSize: 30 * 1000 * 1000
      });
      hls = inst;
      var blob = masterBlob();
      inst.on(Hls.Events.ERROR, function (ev, data) {
        if (!data || !data.fatal || hls !== inst) return;
        if (++hlsErrs > 2) { hlsFail(); return; }
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) inst.startLoad();
        else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) inst.recoverMediaError();
        else hlsFail();
      });
      inst.on(Hls.Events.MANIFEST_PARSED, function () {
        if (blob) { try { URL.revokeObjectURL(blob); } catch (e) {} blob = ''; }
        if (hls !== inst) return;
        hlsErrs = 0;
        if (hlsSource() !== source) { startHls(id); return; }
        if (wasPlaying) { var p = v.play(); if (p && p.catch) p.catch(function () {}); }
        info();
      });
      inst.attachMedia(v);
      inst.loadSource(blob || source);
    }, function () {
      hlsStarting = false;
      unmuteFailed = true;
      if (!isOpen || id !== loadId) return;
      if (hlsSource() !== source) { keepPosition(); play(); }
      flash(I18n.t('player.unmuteFailed'), 4000);
    });
  }

  // Lista de medios del mismo canal con el tipo de reproductor 'picture-by-picture', que Twitch sirve sin anuncios (a menor
  // calidad). Se usa solo mientras la lista normal trae anuncios.
  // Lista de respaldo: hls.js espera esta respuesta para refrescar la lista, así que el total tiene tope (~5 s). Solo se repite un
  // fallo rápido (corte de red puntual), nunca un tiempo agotado.
  function textRetry(u, t0) {
    t0 = t0 || Date.now();
    return Api.timeout(fetch(u).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    }), 3000).then(null, function (e) {
      if (Date.now() - t0 > 1500) throw e;
      return new Promise(function (ok) { setTimeout(ok, 250); }).then(function () { return textRetry(u, t0); });
    });
  }
  // Cada sesión nueva (token + lista maestra) trae su propio anuncio de inicio (~26 s) y después queda limpia. Por eso las
  // sesiones de respaldo se abren con el directo, se conservan aunque traigan anuncio (pedir otra volvería a empezarlo) y se
  // leen cada BACKUP_WARM para que ese anuncio ya haya pasado cuando haga falta. Solo se desecha la que falla.
  // 'tipo@plataforma' = vista previa pedida con la sesión iniciada (solo con la app de TV); el resto, anónimas.
  var SIGNED_BACKUPS = ['autoplay@android', 'picture-by-picture@web'], ANON_BACKUPS = ['embed', 'popout', 'picture-by-picture', 'autoplay'];
  var BACKUP_TYPES = ANON_BACKUPS, bkTi = 0, BACKUP_BUDGET = 4000;
  function cleanList(t) {
    return typeof t === 'string' && t.indexOf('#EXTINF:') >= 0 && !(w.Adblock && (Adblock.needsBackup(t) || Adblock.onlyAds(t)));
  }
  function session(ti) {
    var s = bkS[ti];
    if (s) return s;
    var type = BACKUP_TYPES[ti].split('@');
    s = bkS[ti] = Api.playback(item, type[0], false, type[1]).then(function (r) {
      // sin variantes (fallo al pedir la maestra) no es una sesión: se rechaza para volver a pedirla
      if (!r.variants.length) throw new Error('sin variantes');
      return r.variants;
    });
    // un tipo que Twitch rechaza no se vuelve a pedir enseguida
    s.then(null, function () { setTimeout(function () { if (bkS[ti] === s) delete bkS[ti]; }, BACKUP_WARM * 2); });
    return s;
  }
  // Lista de medios de la sesión ti (la misma calidad que se está viendo o, si no la tiene, la primera H.264).
  function backupList(ti) {
    var name = quals[qi] ? quals[qi].name : '', s = session(ti);
    return s.then(function (vars) {
      var u = '', i;
      for (i = 0; i < vars.length; i++) if (vars[i].name === name && !vars[i].hevc) u = vars[i].url;
      for (i = 0; !u && i < vars.length; i++) if (isH264(vars[i])) u = vars[i].url;
      if (!u) throw new Error('sin variantes');
      return textRetry(u);
    }).then(null, function (e) {
      // solo se desecha si la URL ya no sirve: un corte de red no debe reiniciar el anuncio de la sesión
      if (/^HTTP 4/.test(e && e.message) && bkS[ti] === s) delete bkS[ti];
      throw e;
    });
  }
  function adBackup(done) {
    backupUsedAt = Date.now();
    var id = loadId, over = false, rest = false, left = BACKUP_TYPES.length, ot = 0;
    // hls.js espera este callback para refrescar la lista: tope duro (un intento suelto puede tardar >20 s)
    var dl = setTimeout(function () { finish(''); }, BACKUP_BUDGET);
    function finish(t) { if (over) return; over = true; clearTimeout(dl); clearTimeout(ot); done(id === loadId ? t : ''); }
    function check(ti, fail) {
      backupList(ti).then(function (t) {
        if (over || id !== loadId) return;
        if (cleanList(t)) { bkTi = ti; finish(t); } else fail();
      }, fail);
    }
    function miss() { if (--left === 0) finish(''); }
    // primero la que venía sirviendo (no saltar entre sesiones); si no está limpia o tarda, las demás a la vez
    var first = bkTi;
    function others() {
      if (rest || over || id !== loadId) return;
      rest = true;
      BACKUP_TYPES.forEach(function (type, ti) { if (ti !== first) check(ti, miss); });
    }
    ot = setTimeout(others, 1000);
    check(first, function () { miss(); others(); });
  }
  function warmBackup() {
    if (!adblockHls || isVod) return;
    if (!backupT) backupT = setInterval(warmBackup, BACKUP_WARM);
    loadRecording();
    BACKUP_TYPES.forEach(function (type, ti) { backupList(ti).then(null, function () {}); });
  }

  // Objetivo de latencia (s tras el final de la lista) del directo actual.
  function liveSync() { return liveSyncNow; }
  function applySync() {
    liveSyncNow = Math.min(LIVE_SYNC_MAX, Math.max(LIVE_SYNC_MIN, liveBase + liveExtra));
    if (hls && hls.config) hls.config.liveSyncDuration = liveSyncNow;   // hls.js 0.14 lo lee en cada cálculo
  }
  function setExtra(x) {
    x = Math.min(LIVE_EXTRA_MAX, Math.max(LIVE_EXTRA_MIN, x));
    liveAdjAt = Date.now();
    if (x === liveExtra) return;
    liveExtra = x;
    store('llx', String(x));
    applySync();
  }
  // Atasco con hls.js: si no se debe a un cambio de anuncio/arranque/pausa, la conexión no da abasto con este objetivo.
  function liveStalled() {
    var now = Date.now();
    if (!hls || !adblockHls || isVod || v.paused || v.seeking || document.hidden) return;
    if (adHoldAt && now - adHoldAt < AD_HOLD_MS) return;               // retenido a propósito mientras dura el anuncio
    if (now - liveStartAt < LIVE_GRACE_MS || now - backupUsedAt < 20000) return;
    if (now - lastSeekAt < 2000 || now - liveAdjAt < 10000) return;   // un salto propio, o el mismo bache de red (waiting-playing-waiting) ya contado
    setExtra(liveExtra + 1);
  }
  // Tras un atasco el vídeo queda pegado al borde del directo, sin vídeo por delante, y como los segmentos nuevos solo llegan al ritmo de la
  // emisión se vuelve a parar en cada uno (esperas cada ~2 s, medido también con red sin límite). El único remedio es recuperar el
  // colchón: se retrocede dentro del búfer ya descargado (hls.js conserva el pasado) hasta dejar liveSync() s por delante. Como mucho
  // una vez cada CUSHION_GAP ms (en la TV cada salto provoca un microcorte) y solo si hay vídeo detrás donde volver.
  var CUSHION_GAP = 12000, cushionAt = 0;
  function liveCushion() {
    var now = Date.now();
    if (!hls || !adblockHls || isVod || v.paused || v.seeking || document.hidden) return;
    if (adHoldAt && now - adHoldAt < AD_HOLD_MS) return;            // retenido a propósito mientras dura el anuncio
    if (now - cushionAt < CUSHION_GAP || now - lastSeekAt < 2000 || now - backupUsedAt < 20000) return;   // (tras un cambio de anuncio no: ahí hay huecos, no borde)
    try {
      var b = v.buffered, t = v.currentTime, from = -1, end = -1;
      for (var i = 0; i < b.length; i++) {
        if (b.start(i) <= t + 0.5 && b.end(i) >= t - 0.3) { from = b.start(i); end = b.end(i); }
        else if (b.start(i) > t) return;                       // hay vídeo más adelante: es un hueco, no el borde (lo salta hls.js)
      }
      if (from < 0 || end - t > 1) return;                  // sin buffer, o ya hay colchón
      var target = Math.max(from + 0.3, end - liveSync());
      if (target >= t - 1) return;                           // no hay pasado suficiente al que volver
      cushionAt = now; catchReset();
      v.currentTime = target;
    } catch (e) {}
  }
  // Sin atascos durante un rato: se vuelve a acercar al directo.
  function liveCalm() {
    if (hls && adblockHls && !v.paused && Date.now() - liveAdjAt >= LIVE_CALM_MS && Date.now() - liveStartAt >= LIVE_CALM_MS) setExtra(liveExtra - 0.5);
  }

  function startAdblockHls(id) {
    if (!isOpen || id !== loadId || hlsStarting || unmuteFailed || !w.Adblock) return;
    if (hls) { keepPosition(); stopHls(); }
    var source = hlsSource();
    if (!source) return;
    hlsStarting = true;
    hlsErrs = 0;
    liveBase = LIVE_SYNC_MIN;
    var saved = parseFloat(store('llx'));
    liveExtra = isFinite(saved) ? Math.min(LIVE_EXTRA_MAX, Math.max(LIVE_EXTRA_MIN, saved)) : 0;
    liveStartAt = liveAdjAt = Date.now();
    applySync();
    w.Adblock.start(source, function (Hls, L) {
      if (!isOpen || id !== loadId || !hlsStarting) { hlsStarting = false; return; }
      hlsStarting = false;
      var wasPlaying = !v.paused || !v.getAttribute('src');   // directo recién abierto: aún sin flujo, arranca solo
      keepPosition();
      stopMedia();
      // Baja latencia: Twitch declara TARGETDURATION 5 con segmentos de 2 s, así que el valor de serie de hls.js
      // (3 × targetduration) dejaba el vídeo 15 s por detrás del final de la lista. Se fija en segundos, contando con la
      // precarga que adblock.js convierte en segmentos; la deriva tras un atasco la recupera catchUp (y, si es enorme, hls.js).
      // El objetivo depende del segmento (medido en la TV, webOS 6.5, con la precarga promovida): con 3 s y segmentos de 4 s el
      // búfer por delante bajaba a 0,5 s y había atascos; con segmentos de 2 s y 4 s hubo 0 atascos en 5 min (mínimo 1,4 s por
      // delante). Por eso max(4, segmento + 2), que onSegDur actualiza antes de que hls.js calcule el arranque.
      var cfg = {
        pLoader: L.pLoader, enableWorker: true,
        liveSyncDuration: liveSync(), liveMaxLatencyDuration: LIVE_MAX,
        maxBufferLength: 30, maxMaxBufferLength: 60, maxBufferSize: 30 * 1000 * 1000
      };
      if (L.abrController) cfg.abrController = L.abrController;
      // sin muestras reales al arrancar (el ABR ignora la precarga) hls.js partía de 500 kbps y se quedaba en 160p
      if (w.Adblock.startEstimate) cfg.abrEwmaDefaultEstimate = w.Adblock.startEstimate();
      var inst = new Hls(cfg);
      hls = inst;
      adblockHls = true;
      var blob = masterBlob();
      inst.on(Hls.Events.ERROR, function (ev, data) {
        if (!data || !data.fatal || hls !== inst) return;
        if (++hlsErrs > 2) { hlsFail(); return; }
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) inst.startLoad();
        else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) inst.recoverMediaError();
        else hlsFail();
      });
      inst.on(Hls.Events.MANIFEST_PARSED, function () {
        if (blob) { try { URL.revokeObjectURL(blob); } catch (e) {} blob = ''; }
        if (hls !== inst) return;
        hlsErrs = 0;
        if (hlsSource() !== source) { startAdblockHls(id); return; }
        if (wasPlaying) { var p = v.play(); if (p && p.catch) p.catch(function () {}); }
        info();
        warmBackup();
        liveStartAt = Date.now();   // el arranque lento no cuenta como atasco
      });
      inst.attachMedia(v);
      inst.loadSource(blob || source);
    }, function () {
      hlsStarting = false;
      unmuteFailed = true;
      adblockHls = false;
      if (!isOpen || id !== loadId) return;
      play();                                           // sin hls.js: reproductor nativo con la lista original
      flash(I18n.t('player.adblockFailed'), 4000);
    }, {
      backup: (quals[qi] && quals[qi].hevc) ? null : adBackup,   // el respaldo no sirve HEVC: se cambia a H.264 (ver switchHevcAd)
      onAd: switchHevcAd,
      onNoBackup: switchRecording,
      onBlock: function () {
        if (!isOpen || id !== loadId || !adblockHls || Date.now() - openedAt < PREROLL_MS) return;
        flash(I18n.t('player.adblockOn'), 3000);
      },
      onHold: function () {
        if (!isOpen || id !== loadId) return;
        adHoldAt = Date.now();
      },
      onLeak: function () { adLeakAt = Date.now(); },
      onSegDur: function (dur) {
        liveBase = Math.max(LIVE_SYNC_MIN, dur + 2);
        applySync();
      }
    });
  }

  function checkUnmute(id, known) {
    if (!isVod || unmuteFailed || !w.Unmute || Settings.get('unmute') === 'off') return;
    if (known === true) { startHls(id); return; }
    var u = probeUrl();
    if (!u) return;
    w.Unmute.detect(u).then(function (on) {
      if (!on || id !== loadId || !isOpen) return;
      startHls(id);
    }, function () {});
  }

  function play() {
    pausedAt = 0;                                       // un flujo nuevo empieza en vivo: no hay pausa que recuperar
    var useAdblock = !isVod && Settings.get('adblock') === 'on' && !!w.Adblock && !unmuteFailed;
    var nativeOnly = !!(quals[qi] && quals[qi].hevc) && !useAdblock;   // HEVC/AV1 (1440p...) sin bloqueo de anuncios: reproductor nativo (hls.js no se usa en VOD)
    if (nativeOnly && (hls || hlsStarting)) { keepPosition(); stopHls(); stopMedia(); }
    if (adblockHls && !useAdblock) stopHls();           // el ajuste se apagó (o hls.js falló): vuelve al reproductor nativo
    if (useAdblock) { loadRecording(); startAdblockHls(loadId); startAds(); return; }
    if (!nativeOnly && (hls || hlsStarting)) { startHls(loadId); return; }
    v.src = quals[qi].url;
    var p = v.play();
    if (p && p.catch) p.catch(function () {});
    info();
    startAds();
  }

  function load() {
    var id = ++loadId;
    hevcAdQi = 0; recOn = false; userPaused = false;
    var fresh = isVod && !resumeAt;                     // VOD recién abierto (no un reintento): ¿por dónde iba?
    say(I18n.t('loading'));
    stop();
    Promise.all([Api.playback(item), fresh ? Resume.get(item.id, item.duration) : 0]).then(function (a) {
      if (id !== loadId) return;
      var r = a[0];
      quals = [{ name: 'Auto', url: r.master }].concat(r.variants);
      var saved = store('tq'); qi = 0;
      for (var i = 0; i < quals.length; i++) if (quals[i].name === saved && !badQ[saved]) qi = i;
      if (fresh && a[1] > 0 && !resumeAt) { resumeAt = a[1]; flash(I18n.t('player.resumed', { t: hms(a[1]) }), 4000); }
      if (r.subonly) flash(I18n.t('player.subonly'), 5000);
      play();
      checkUnmute(id, r.muted);
    }).catch(function (e) {
      if (id !== loadId) return;
      say(e.offline ? I18n.t(isVod ? 'player.vodUnavailable' : 'player.offline') : I18n.t('player.error', { msg: e.message }));
    });
  }

  function renderMenu() {
    var h = '';
    for (var i = 0; i < quals.length; i++)
      h += '<div class="qi' + (i === mi ? ' foc' : '') + '" data-i="' + i + '">' + (i === qi ? '● ' : '') + quals[i].name + '</div>';
    qm.innerHTML = h;
  }

  // Un salto de reanudado aún sin aplicar manda sobre currentTime (que sería el 0 de antes del salto)
  function keepPosition() { if (isVod && !resumeAt && v.getAttribute('src') && v.currentTime > 1) resumeAt = v.currentTime; }

  function resetSeek() { clearTimeout(seekT); seekTarget = null; seekStreak = 0; }

  function close() {
    savePos(true);
    loadId++; isOpen = false; menu = false; resumeAt = 0; hevcAdQi = 0; bkS = {}; rec = null; recOn = false; clearTimeout(hideT); clearTimeout(toastT); resetSeek();
    Points.stop(); Chat.detach(); applyChat(); stopAds(); Notify.stop(); stopLiveInfo(); follow.set('');
    stop(); say(''); st.hidden = true; toast.hidden = true;
    el.hidden = true; qm.hidden = true; ovl.hidden = true;
    var last = item;
    item = null; quals = [];
    if (onClose) onClose(last);
  }

  function open(it, cb) {
    item = it; onClose = cb; isOpen = true; retried = false; menu = false; isVod = it.type === 'video';
    resumeAt = 0; unmuteFailed = false; hlsErrs = 0; hevcAdQi = 0;
    openedAt = Date.now();
    BACKUP_TYPES = w.Auth && Auth.tvSession() ? SIGNED_BACKUPS.concat(ANON_BACKUPS) : ANON_BACKUPS;
    bkS = {}; bkTi = 0; adLeakAt = 0; adHoldAt = 0; rec = null; recAt = 0; recOn = false; recLeftAt = 0;      // las sesiones de respaldo son del canal: sobreviven a las recargas
    resetSeek();
    el.hidden = false; qm.hidden = true; st.hidden = true;
    quals = []; qi = 0;
    focusDefault();
    info(); showOvl(); load(); startPoints(); startChat(); startLiveInfo();
    follow.set(it.login, it.name);
    Notify.start(isVod ? '' : it.login);               // aviso de directos de canales seguidos (en un VOD se avisa de todos)
  }

  // Pasa a otro contenido sin salir del reproductor (el aviso de directos): cierra lo actual (guarda la posición, para chat, puntos,
  // anuncios...) sin llamar a onClose, para que al salir el foco vuelva donde estaba antes de abrir el reproductor.
  function goTo(it) {
    if (!isOpen) return;
    var cb = onClose;
    onClose = null;
    Notify.hold();                                      // sigue viendo: el aviso no vuelve a tomar la lista de cero
    close();
    open(it, cb);
  }

  /* ---------- saltos acelerados (VOD) ----------
     Cada pulsación rápida (<700 ms desde la anterior) sube un escalón: 10, 10, 30, 30, 60, 60, 120, 120, 300 s.
     El salto real se aplica una sola vez, 450 ms después de la última pulsación (los seeks HLS son caros en TVs modestas). */
  function applySeek() {
    if (!isOpen || seekTarget === null) return;
    var t = seekTarget;
    seekTarget = null;
    try { v.currentTime = t; } catch (e) {}
    renderState(); updTime();
  }
  function seekPress(dir, big) {
    var now = Date.now();
    seekStreak = now - seekLast < 700 ? seekStreak + 1 : 1;
    seekLast = now;
    var step = STEPS[Math.min(seekStreak - 1, STEPS.length - 1)];
    if (big && step < 30) step = 30;
    if (seekTarget === null) seekFrom = v.currentTime;
    var d = duration();
    seekTarget = Math.max(0, Math.min(d > 2 ? d - 2 : 1e9, (seekTarget === null ? v.currentTime : seekTarget) + dir * step));
    renderState(); updTime();
    clearTimeout(seekT);
    seekT = setTimeout(applySeek, 450);
  }

  function togglePause() {
    if (v.paused) { userPaused = false; var p = v.play(); if (p && p.catch) p.catch(function () {}); } else { userPaused = true; v.pause(); }
  }

  // Directos en pausa: el emisor sigue en vivo, así que al reanudar se salta al borde en vivo, no al punto pausado.
  // Borde según el reproductor (null si no hay rangos seekables utilizables).
  function liveEdge() {
    try {
      var s = v.seekable, n = s ? s.length : 0;
      var e = n > 0 ? s.end(n - 1) : 0;
      return e > 0 && isFinite(e) ? e : null;
    } catch (x) { return null; }
  }
  // Llamada desde el evento 'play'. Una sola vez por pausa (pausedAt se borra antes de actuar). El seek no dispara
  // pause/play; si no hay borde o la pausa fue muy larga, se recarga el flujo (load() pide un token nuevo).
  function resumeLive() {
    var gap = pausedAt ? Date.now() - pausedAt : 0;
    pausedAt = 0;
    if (!isOpen || isVod || !v.getAttribute('src') || gap < LIVE_SKIP_MS) return;
    var edge = gap < LIVE_RELOAD_MS ? liveEdge() : null;
    if (edge !== null) {
      // con hls.js el final de seekable incluye la precarga (aún descargándose): se salta liveSync() s antes, donde ya hay datos
      if (hls) edge = Math.max(v.currentTime, edge - (recOn ? REC_SYNC : liveSync()));
      try { v.currentTime = edge; } catch (e) { edge = null; }
    }
    if (edge === null) load();
  }

  // Atasco en un directo: el reproductor nativo se queda esperando segmentos que ya no llegan (su posición se pasa del final
  // de la lista y nunca se recupera solo). Tras STALL_MS sin datos salta al borde en vivo; si sigue parado, recarga el flujo.
  // Con hls.js (bloqueo de anuncios) recarga el flujo directamente.
  var stallT = 0, stallTries = 0;
  // Deriva de un directo por hls.js: cada atasco suma su duración al retraso y el búfer se llena hasta el borde. Con más de
  // liveSync() + LIVE_DRIFT s ya descargados por delante (8 con segmentos de 2 s, 10 con los de 4 s) durante CATCH_HOLD ms se salta dentro del búfer
  // hasta dejar liveSync() s por delante (el mismo punto que el arranque); en régimen hay 1,4-3 s de más sobre el objetivo, no se llega al umbral.
  // No pide nada a la red, pero en la TV (webOS 6.5) cada salto con currentTime, aunque caiga dentro del búfer, provoca un 'waiting' (un microcorte):
  // por eso solo se salta con una deriva grande y como mucho una vez cada CATCH_GAP ms. Acelerar no sirve: playbackRate = 1.1 se acepta
  // pero el vídeo sigue a 1× (comprobado). El reproductor nativo no se toca.
  var CATCH_HOLD = 3000, CATCH_GAP = 30000, farSince = 0, caughtAt = 0;
  function catchReset() { farSince = 0; }
  function bufferEnd() {
    try {
      var b = v.buffered, t = v.currentTime;
      for (var i = 0; i < b.length; i++) if (b.start(i) <= t + 0.5 && b.end(i) > t) return b.end(i);
    } catch (e) {}
    return 0;
  }
  function catchUp() {
    var end = isOpen && !isVod && hls && !recOn && !v.paused && !v.seeking ? bufferEnd() : 0, now = Date.now();
    if (!end) { catchReset(); return; }
    if (end - v.currentTime > liveSync() + LIVE_DRIFT) {
      if (!farSince) farSince = now;
      if (now - farSince >= CATCH_HOLD && now - caughtAt >= CATCH_GAP) {
        catchReset(); caughtAt = now;
        // nunca hacia atrás (con el umbral relativo al objetivo no debería darse)
        if (end - liveSync() > v.currentTime) { try { v.currentTime = end - liveSync(); } catch (e) {} }
      }
    } else farSince = 0;
  }

  function stallStop() { clearTimeout(stallT); stallT = 0; stallTries = 0; }
  function stallWatch() {
    if (isVod || stallT || !isOpen) return;
    stallT = setTimeout(function () {
      stallT = 0;
      if (!isOpen || isVod || v.paused || document.hidden || !v.getAttribute('src') || v.readyState >= 3) return;
      // con el anuncio retenido (lista limpia repetida mientras falla el respaldo) se espera a que acabe: recargar perdería la lista
      if (adHoldAt && Date.now() - adHoldAt < AD_HOLD_MS) { stallWatch(); return; }
      var edge = liveEdge();
      // con hls.js (bloqueo de anuncios) no se salta al borde: en un cambio de anuncio a respaldo el salto lo hace él y puede
      // quedarse esperando segmentos que ya no están; se recarga directamente
      if (!hls && stallTries++ === 0 && edge !== null) {
        try { v.currentTime = Math.max(0, edge - 3); } catch (e) {}
        stallWatch();
      } else {
        stallTries = 0;
        retried = false;
        load();
      }
    }, w.CONFIG.STALL_MS || 8000);
  }

  function openMenu() {
    if (quals.length < 2) { flash(I18n.t('player.noQualities'), 1500); return; }
    menu = true; mi = qi; qm.hidden = false; renderMenu();
  }

  function pick(i) {
    hevcAdQi = 0;
    if (recOn) { recOn = false; stopHls(); }
    qi = i; store('tq', quals[qi].name);
    if (isVod) resumeAt = seekTarget !== null ? seekTarget : (resumeAt || v.currentTime);   // no perder la posición al cambiar de calidad
    resetSeek();
    menu = false; qm.hidden = true; say(I18n.t('loading')); play();
  }

  // Acción de un botón del panel (con OK o con el puntero).
  function act(a) {
    if (a === 'pause') togglePause();
    else if (a === 'back') seekPress(-1, false);
    else if (a === 'fwd') seekPress(1, false);
    else if (a === 'quality') openMenu();
    else if (a === 'chat') toggleChat();
    else if (a === 'follow') follow.toggle();
    else if (a === 'close') close();
  }

  // Devuelve true si consumió la tecla.
  function key(k) {
    if (!isOpen) return false;
    if (k === 'refresh') { toggleChat(); return true; }          // botón Rojo: muestra u oculta el chat (sin sacar el panel)
    var hidden = ovl.hidden;
    showOvl();
    if (menu) {
      if (k === 'up' && mi > 0) mi--;
      else if (k === 'down' && mi < quals.length - 1) mi++;
      else if (k === 'ok') { pick(mi); return true; }
      else if (k === 'back') { menu = false; qm.hidden = true; return true; }
      renderMenu();
      return true;
    }
    if (k === 'back' || k === 'stop') close();
    else if (k === 'playpause') togglePause();
    else if (k === 'play') { var p = v.play(); if (p && p.catch) p.catch(function () {}); }
    else if (k === 'pause') { userPaused = true; v.pause(); }
    else if (isVod && (k === 'rw' || k === 'ff')) seekPress(k === 'rw' ? -1 : 1, true);
    else if (hidden && (k === 'ok' || k === 'left' || k === 'right' || k === 'up' || k === 'down')) {
      focusDefault();                                  // con el panel oculto: OK pausa y las flechas solo lo muestran
      if (k === 'ok') togglePause();
    }
    else if (cur === bar) {                            // barra de progreso (VOD)
      if (k === 'left' || k === 'right') seekPress(k === 'left' ? -1 : 1, false);
      else if (k === 'down') focusDefault();
      else if (k === 'ok') togglePause();
    }
    else {
      var bs = btns(), i = bs.indexOf(cur);
      if (k === 'left' && i > 0) setFoc(bs[i - 1]);
      else if (k === 'right' && i < bs.length - 1) setFoc(bs[i + 1]);
      else if (k === 'up' && isVod) setFoc(bar);
      else if (k === 'ok') act(cur.getAttribute('data-a'));
    }
    return true;
  }

  // Puntero del mando mágico: pulsar un botón o una calidad, y mover el puntero muestra el panel.
  ctl.addEventListener('click', function (e) {
    var b = e.target;
    while (b && b !== ctl && b.className.indexOf('pb') < 0) b = b.parentNode;
    if (!isOpen || !b || b === ctl) return;
    showOvl(); setFoc(b); act(b.getAttribute('data-a'));
  });
  qm.addEventListener('click', function (e) {
    var i = e.target.getAttribute && e.target.getAttribute('data-i');
    if (isOpen && menu && i !== null && i !== undefined) pick(+i);
  });
  el.addEventListener('mousemove', function () {
    var now = Date.now();
    if (!isOpen || now - lastMove < 300) return;
    lastMove = now;
    showOvl();
  });
  I18n.onChange(function () { if (isOpen && item) info(); });

  v.addEventListener('playing', function () { retried = false; stallStop(); say(''); renderState(); });
  v.addEventListener('seeking', function () { lastSeekAt = Date.now(); catchReset(); });
  v.addEventListener('seeked', function () { lastSeekAt = Date.now(); });   // un salto (propio o tras un atasco): se mide desde cero
  v.addEventListener('waiting', function () {
    catchReset();
    if (isOpen) {
      say(I18n.t('loading'));
      stallWatch(); liveStalled(); liveCushion();
    }
  });
  v.addEventListener('stalled', stallWatch);
  v.addEventListener('timeupdate', function () { updTime(); savePos(false); catchUp(); liveCalm(); });
  v.addEventListener('loadstart', function () { resumeTry = 0; });      // flujo nuevo (calidad, hls.js, reintento): intentos de salto de cero
  ['loadedmetadata', 'durationchange', 'canplay', 'playing', 'seeked'].forEach(function (e) { v.addEventListener(e, applyResume); });
  // Con src quitado (stop() al cerrar o al pasar a segundo plano) la pausa no cuenta: no es del usuario.
  v.addEventListener('pause', function () {
    if (isOpen && v.getAttribute('src')) { if (!isVod && !pausedAt) pausedAt = Date.now(); savePos(true); renderState(); showOvl(); }
  });
  v.addEventListener('play', function () { if (isOpen) { userPaused = false; resumeLive(); renderState(); showOvl(); } });
  v.addEventListener('error', function () {
    if (!isOpen || !v.getAttribute('src') || hls || hlsStarting) return;
    if (!retried) { retried = true; keepPosition(); load(); }   // un reintento con token nuevo, sin perder la posición
    else if (qi > 0 && quals.length) {                          // esa calidad no se puede reproducir: vuelve a Auto
      badQ[quals[qi].name] = true;
      keepPosition();
      flash(I18n.t('player.qualityFallback', { q: quals[qi].name }), 4000);
      qi = 0; retried = false;
      say(I18n.t('loading')); play();
    }
    else say(I18n.t('player.cantPlay'));
  });

  // Si la app pasa a segundo plano, se libera el decoder y se cierran chat y puntos; al volver se retoma todo.
  document.addEventListener('visibilitychange', function () {
    if (!isOpen) return;
    if (document.hidden) { savePos(true); keepPosition(); loadId++; stop(); Points.stop(); Chat.detach(); stopAds(); stopLiveInfo(); }
    else { retried = false; load(); startPoints(); startChat(); startLiveInfo(); }
  });

  Settings.onChange(function (k) {
    layoutChat();
    if (!isOpen) return;
    if (k === 'unmute' && isVod) {
      if (Settings.get('unmute') === 'off') {
        if (hls || hlsStarting) { keepPosition(); stopHls(); play(); }
      } else {
        unmuteFailed = false;
        checkUnmute(loadId, false);
      }
    } else if ((k === 'adblock' || k === 'usher') && !isVod) {
      unmuteFailed = false;
      retried = false;
      hevcAdQi = 0;
      load();                                           // otro token/lista de usher y, si toca, por hls.js
    }
  });

  w.Player = { open: open, goTo: goTo, key: key, atTop: function () { return !ovl.hidden && (!isVod || cur === bar); }, isOpen: function () { return isOpen; }, chatShown: function () { return el.classList.contains('chat'); } };
})(window);
