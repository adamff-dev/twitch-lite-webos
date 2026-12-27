/* Bloqueo de anuncios en un directo: reproduce por MSE (hls.js, el mismo que usa unmute.js) y quita de la lista de medios
   los segmentos de publicidad que Twitch inserta en ella ("stitched ads").
   Un segmento es anuncio si su EXTINF trae un título distinto de "live" (los anuncios llevan el del anunciante) o si su
   tramo de PROGRAM-DATE-TIME cae dentro de un #EXT-X-DATERANGE de clase "stitched-ad" (algunos anuncios llegan con título
   "live"); esos DATERANGE se descartan. Al empezar un anuncio la lista trae los últimos segmentos de la emisión seguidos de
   los del anunciante (y luego solo los del anunciante): quitarlos dejaría al reproductor sin datos en cuanto agotase los
   primeros, así que en cuanto aparece un segmento de anuncio tras uno de la emisión se pide la lista del mismo canal con otro
   tipo de reproductor (el reproductor la da el callback opts.backup), que Twitch sirve sin anuncios. Si el respaldo falla, se
   reutiliza unos segundos (STALE_MS) la última lista limpia de esa misma URL; pasado eso, o si aún no la hay, se deja ver el
   anuncio y se avisa con opts.onLeak (ads.js lo silencia): es preferible a una pantalla negra. En cada refresco se vuelve a
   probar el respaldo. Sin respaldo (p. ej. HEVC) opts.onAd puede cambiar de flujo antes. */
(function (w) {
  'use strict';

  function isAdTitle(t) { return !!t && t !== 'live'; }
  function ms(s) { var t = Date.parse(s); return isNaN(t) ? 0 : t; }

  // Tramos [inicio, fin] (ms epoch) de los anuncios marcados con #EXT-X-DATERANGE de clase "stitched-ad".
  function adRanges(text) {
    var re = /^#EXT-X-DATERANGE:.*$/gm, m, out = [], s, d, a;
    while ((m = re.exec(String(text)))) {
      if (!/stitched-ad/i.test(m[0])) continue;
      s = /START-DATE="([^"]+)"/.exec(m[0]);
      a = s ? ms(s[1]) : 0;
      if (!a) continue;
      d = /(?:^|,)(?:DURATION|PLANNED-DURATION)="?([\d.]+)"?/.exec(m[0]);
      out.push([a, a + (d ? parseFloat(d[1]) * 1000 : 30000)]);
    }
    return out;
  }
  function inAdRange(ranges, at, dur) {
    for (var i = 0; i < ranges.length; i++) if (at < ranges[i][1] && at + dur > ranges[i][0]) return true;
    return false;
  }

  // Un segmento es anuncio si su EXTINF trae un título distinto de "live" o si su tramo (PROGRAM-DATE-TIME) cae dentro
  // de un DATERANGE stitched-ad: algunos anuncios llegan con título "live". Devuelve una marca por segmento, en orden.
  function adFlags(text) {
    var src = String(text), lines = src.split(/\r?\n/), ranges = adRanges(src), flags = [];
    var pdt = 0, dur = 0, title = '', m, i, l;
    for (i = 0; i < lines.length; i++) {
      l = lines[i];
      if (l.indexOf('#EXT-X-PROGRAM-DATE-TIME:') === 0) pdt = ms(l.slice(25));
      else if (l.indexOf('#EXTINF:') === 0) {
        m = /^#EXTINF:([\d.]+),?(.*)$/.exec(l);
        dur = m ? parseFloat(m[1]) * 1000 : 0;
        title = m ? m[2] : '';
      } else if (l && l.charAt(0) !== '#') {
        flags.push(isAdTitle(title) || (!!pdt && inAdRange(ranges, pdt, dur)));
        if (pdt) pdt += dur;
        title = ''; dur = 0;
      }
    }
    return flags;
  }

  // true si la lista tiene segmentos de anuncio y ninguno de la emisión
  function onlyAds(text) {
    var f = adFlags(text), ads = 0, live = 0, i;
    for (i = 0; i < f.length; i++) if (f[i]) ads++; else live++;
    return ads > 0 && live === 0;
  }

  // true si hay anuncio tras algún segmento de la emisión (empieza un anuncio: los segmentos de la emisión se agotan enseguida
  // y el reproductor se quedaría sin datos) o si todo es anuncio. Con los anuncios solo al principio (el anuncio acaba) basta
  // quitarlos.
  function needsBackup(text) {
    var f = adFlags(text), ads = 0, seenLive = false, lateAd = false, i;
    for (i = 0; i < f.length; i++) {
      if (f[i]) { ads++; if (seenLive) lateAd = true; }
      else seenLive = true;
    }
    return ads > 0 && (lateAd || !seenLive);
  }

  function filterVariantPlaylist(text) {
    var lines = String(text).split(/\r?\n/);
    var flags = adFlags(text), out = [], removed = 0, kept = 0, lead = 0, fi = 0, i = 0, l;
    // Los números de segmento son implícitos (MEDIA-SEQUENCE + posición). Quitar un anuncio que tiene emisión detrás
    // renumeraría los segmentos siguientes, y volverían a cambiar de número en cuanto el anuncio quedase al principio de la
    // lista: hls.js los tomaría por nuevos y los descargaría otra vez. Por eso ese anuncio se quita junto con todo lo que
    // tiene delante (lo más antiguo de la lista), como uno inicial: la secuencia avanza y cada segmento conserva su número.
    var cut = -1, liveAfter = false, j;
    for (j = flags.length - 1; j >= 0; j--) {
      if (!flags[j]) liveAfter = true;
      else if (liveAfter) { cut = j; break; }
    }
    while (i < lines.length) {
      l = lines[i];
      if (l.indexOf('#EXT-X-DATERANGE:') === 0 && /stitched-ad/i.test(l)) { i++; continue; }
      if (l.indexOf('#EXTINF:') === 0) {
        var seg = fi++, ad = !!flags[seg];
        i++;
        if (ad || seg <= cut) {
          removed++;
          if (!kept) lead++;                                           // al principio: la secuencia avanza
          if (i < lines.length && lines[i].charAt(0) !== '#') i++;     // su URI
          continue;
        }
        kept++;
        out.push(l);
        continue;
      }
      out.push(l);
      i++;
    }
    if (!removed) return text;
    if (!kept) return text;                                            // todo era anuncio: no se vacía la lista
    // la precarga (#EXT-X-TWITCH-PREFETCH) durante un anuncio apunta a segmentos del propio anuncio
    return out.filter(function (x) { return x.indexOf('#EXT-X-TWITCH-PREFETCH:') !== 0; }).map(function (x) {
      var q = /^#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(x);
      return q && lead ? '#EXT-X-MEDIA-SEQUENCE:' + (parseInt(q[1], 10) + lead) : x;   // los números de segmento no se desplazan
    }).join('\n');
  }

  /* Baja latencia: (1) quita #EXT-X-START (con un anuncio de inicio Twitch pone TIME-OFFSET=0 y hls.js empezaría por el
     principio de la ventana, ~30 s por detrás) y (2) convierte la PRIMERA línea #EXT-X-TWITCH-PREFETCH (el segmento que el
     CDN está emitiendo ahora, ~2 s por delante del último completo) en un segmento normal: su petición termina cuando se
     acaba de emitir. Solo la primera: justo antes de un anuncio, con la lista aún toda "live", las siguientes ya apuntan a
     segmentos del anuncio (visto en directos reales, 3 de 3). Y solo si la lista acaba en un segmento de la emisión.
     Duración: la del último segmento. */
  var promoted = [];   // URLs promovidas por lowLatency (las últimas 50, sin duplicados)
  function isPromoted(url) { return !!url && promoted.indexOf(url) >= 0; }

  function lowLatency(text) {
    var src = String(text), lines = src.split(/\r?\n/), ranges = adRanges(src), out = [], dur = '', last = '', i, l, m;
    var pdt = 0, sdur = 0, title = '', lastPdt = 0, lastDur = 0, lastAd = false;
    for (i = 0; i < lines.length; i++) {
      l = lines[i];
      if (l.indexOf('#EXT-X-START:') === 0) continue;
      if (l.indexOf('#EXT-X-PROGRAM-DATE-TIME:') === 0) pdt = ms(l.slice(25));
      else if ((m = /^#EXTINF:([\d.]+),?(.*)$/.exec(l))) { dur = m[1]; last = m[2]; sdur = parseFloat(m[1]) * 1000 || 0; title = m[2]; }
      else if (l && l.charAt(0) !== '#') {
        lastAd = isAdTitle(title) || (!!pdt && inAdRange(ranges, pdt, sdur));
        lastPdt = pdt; lastDur = sdur;
        if (pdt) pdt += sdur;
        title = ''; sdur = 0;
      }
      out.push(l);
    }
    // Si el último segmento (o el tramo que ocuparía la precarga) cae en un DATERANGE de anuncio, no se promueve: la lista aún
    // dice "live" pero el primer segmento de la precarga ya es del anuncio.
    var pvDur = parseFloat(dur) * 1000 || 0;
    if (last === 'live' && dur && !lastAd && !(lastPdt && lastDur && inAdRange(ranges, lastPdt + lastDur, pvDur))) {
      for (i = 0; i < out.length; i++) {
        if (out[i].indexOf('#EXT-X-TWITCH-PREFETCH:') === 0) {
          m = out[i].slice(23);
          if (promoted.indexOf(m) < 0) { promoted.push(m); if (promoted.length > 50) promoted.shift(); }
          out[i] = '#EXTINF:' + dur + ',live\n' + m;
          break;
        }
      }
    }
    return out.join('\n');
  }

  /* Duración (s) del último segmento de una lista de medios (0 si no hay #EXTINF). Con ella player.js ajusta el objetivo de
     latencia: el búfer por delante de la reproducción baja a ~0,5 s con segmentos de 4 s y un objetivo de 3 s. */
  function segDuration(text) {
    var re = /^#EXTINF:([\d.]+)/gm, m, d = 0;
    while ((m = re.exec(String(text)))) d = parseFloat(m[1]);
    return d > 0 && isFinite(d) ? d : 0;
  }

  var STALE_MS = 8000; // cuánto se puede repetir la última lista limpia (o esperar una) mientras el respaldo falla
  var STUCK_MS = 4000;   // empieza un anuncio sin respaldo: cuánto se espera sin segmentos nuevos antes de dejarlo ver

  function lastUri(text) {
    var l = String(text).split(/\r?\n/), i;
    for (i = l.length - 1; i >= 0; i--) if (l[i] && l[i].charAt(0) !== '#') return l[i];
    return '';
  }

  function makeAdblockLoaders(Hls, opts) {
    opts = opts || {};
    var clean = {};       // url de la lista de medios -> { text, at }: última lista sin anuncios entregada a hls.js
    var progress = {};    // url -> { uri, at }: último segmento de la emisión visto mientras se filtra un anuncio sin respaldo
    var told = false;     // ya se avisó (onBlock) de este bloque de anuncios
    // solo cuando el anuncio se sustituye de verdad (respaldo o lista limpia repetida), no por el mero hecho de venir en la lista
    function blocked() {
      if (told) return;
      told = true;
      if (opts.onBlock) { try { opts.onBlock(); } catch (e) {} }
    }
    var Base = Hls && Hls.DefaultConfig && Hls.DefaultConfig.loader;

    function Playlist(config) { if (Base) Base.call(this, config); }
    Playlist.prototype = Object.create(Base ? Base.prototype : {});
    Playlist.prototype.constructor = Playlist;
    Playlist.prototype.abort = function () {
      if (this._cancel) this._cancel();
      if (Base && Base.prototype.abort) return Base.prototype.abort.apply(this, arguments);
    };
    Playlist.prototype.destroy = function () {
      if (this._cancel) this._cancel();
      if (Base && Base.prototype.destroy) return Base.prototype.destroy.apply(this, arguments);
      if (Base && Base.prototype.abort) return Base.prototype.abort.apply(this, arguments);
    };
    Playlist.prototype.load = function (context, config, callbacks) {
      var dead = false;
      this._cancel = function () { dead = true; };   // una respuesta del respaldo que llegue tarde no se entrega
      var cb = {
        onSuccess: function (response, stats, ctx, xhr) {
          var txt = response && response.data;
          var stale = false;   // se entrega la lista limpia de antes: no cuenta como nueva
          function pass() {
            if (dead) return;
            if (typeof response.data === 'string' && response.data.indexOf('#EXT-X-STREAM-INF') < 0) {
              try { if (!stale && response.data.indexOf('#EXTINF:') >= 0 && !needsBackup(response.data)) clean[context.url] = { text: response.data, at: Date.now() }; } catch (e) {}
              try { response.data = lowLatency(response.data); } catch (e) {}
              // antes de entregarla: hls.js calcula la posición de arranque al procesar esta lista
              if (opts.onSegDur) { try { var sd = segDuration(response.data); if (sd) opts.onSegDur(sd); } catch (e) {} }
            }
            if (callbacks.onSuccess) callbacks.onSuccess(response, stats, ctx, xhr);
          }
          if (typeof txt === 'string' && txt.indexOf('#EXTM3U') === 0 && txt.indexOf('#EXT-X-STREAM-INF') < 0) {
            var all = false, need = false, ads = false;
            try {
              var f = adFlags(txt), adsN = 0, liveN = 0, seenLive = false, late = false, fi;
              for (fi = 0; fi < f.length; fi++) {
                if (f[fi]) { adsN++; if (seenLive) late = true; }
                else { liveN++; seenLive = true; }
              }
              ads = adsN > 0;
              all = ads && liveN === 0;
              need = ads && (late || !seenLive);
            } catch (e) {}
            if (!ads) told = false;
            if (need && !opts.backup && opts.onAd && opts.onAd()) return;   // p. ej. HEVC: el reproductor cambia a H.264 y recarga
            if (need && opts.backup) {
              opts.backup(function (fresh) {
                if (dead) return;
                var good = typeof fresh === 'string' && fresh.indexOf('#EXTINF:') >= 0 && !needsBackup(fresh) && !onlyAds(fresh);
                if (good) { blocked(); try { response.data = filterVariantPlaylist(fresh); } catch (e) { response.data = fresh; } pass(); return; }   // quita restos de anuncio al principio
                noBackup();
              });
              return;
            }
            noBackup();
            return;
          }
          pass();
          // Sin respaldo limpio: se quitan los anuncios si queda emisión; si todo es anuncio, se repite la lista limpia solo si
          // es muy reciente y, si no, se deja ver (opts.onLeak lo silencia): nunca se retiene la imagen en negro o congelada.
          function noBackup() {
            if (need && opts.onNoBackup && opts.onNoBackup()) return;   // el reproductor cambia de fuente: esta lista no se entrega
            var last = clean[context.url];
            if (all && last && Date.now() - last.at < STALE_MS) {
              response.data = last.text; stale = true;
              blocked();
              if (opts.onHold) { try { opts.onHold(); } catch (e) {} }
            } else {
              if (all && opts.onLeak) { try { opts.onLeak(); } catch (e) {} }
              try { response.data = filterVariantPlaylist(txt); } catch (e) {}
              // Al empezar un anuncio, filtrarlo deja la lista sin novedades y el búfer se agota: pasado STUCK_MS se deja ver.
              if (need && !all) {
                var uri = lastUri(response.data), p = progress[context.url];
                if (!p || p.uri !== uri) progress[context.url] = { uri: uri, at: Date.now() };
                else {
                  stale = true;   // no renueva la caducidad de la última lista limpia
                  if (Date.now() - p.at >= STUCK_MS) {
                    response.data = txt;
                    if (opts.onLeak) { try { opts.onLeak(); } catch (e) {} }
                  }
                }
              }
            }
            pass();
          }
        },
        onProgress: callbacks.onProgress,
        onError: callbacks.onError,
        onTimeout: callbacks.onTimeout
      };
      Base.prototype.load.call(this, context, config, cb);
    };

    var res = { pLoader: Playlist };

    /* Un fragmento promovido (ver lowLatency) se pide antes de terminar de emitirse: sus datos llegan al ritmo de emisión
       (~4 s de descarga para 4 s de vídeo en la TV; los ya completos tardan ~60 ms). El estimador de hls.js tomaría eso por
       el ancho de banda (≈ bitrate del nivel actual) y Auto no subiría de calidad, y _abandonRulesCheck lo abortaría por lento. */
    var BaseAbr = Hls && Hls.DefaultConfig && Hls.DefaultConfig.abrController;
    if (BaseAbr) {
      var Abr = function (hls) { BaseAbr.call(this, hls); };
      Abr.prototype = Object.create(BaseAbr.prototype);
      Abr.prototype.constructor = Abr;
      var fragPromoted = function (f) { return !!f && (isPromoted(f.relurl) || isPromoted(f.url)); };
      Abr.prototype._abandonRulesCheck = function () {
        if (fragPromoted(this.fragCurrent)) return;
        return BaseAbr.prototype._abandonRulesCheck.apply(this, arguments);
      };
      Abr.prototype.onFragBuffered = function (data) {
        var f = data && data.frag, st = data && data.stats;
        if (fragPromoted(f) && !f.bitrateTest && st && f.duration && (st.tload - st.tfirst) <= f.duration * 1000 * 1.2) return;
        var r = BaseAbr.prototype.onFragBuffered.apply(this, arguments);
        saveEstimate(this);   // llegó aquí: hubo muestra real (los promovidos a ritmo de emisión ya han salido arriba)
        return r;
      };
      res.abrController = Abr;
    }
    return res;
  }

  /* Estimación de ancho de banda inicial para hls.js. Como el ABR ignora la precarga promovida (ver makeAdblockLoaders), al
     arrancar no hay ninguna muestra real y hls.js usa abrEwmaDefaultEstimate (500 kbps de serie): se quedaba en 160p hasta que
     llegaba una muestra real, que podía tardar mucho. Se guarda la última estimación real (llbw, bps) y se usa para arrancar. */
  var BW_KEY = 'llbw', BW_MIN = 1e6, BW_MAX = 5e7, BW_DEF = 5e6, BW_EVERY = 10000;

  function startEstimate() {
    var n = NaN;
    try { n = parseInt(localStorage.getItem(BW_KEY), 10); } catch (e) {}
    if (!isFinite(n) || n <= 0) return BW_DEF;
    return Math.min(BW_MAX, Math.max(BW_MIN, n));
  }

  function saveEstimate(abr) {
    try {
      var now = Date.now();
      if (abr._bwSavedAt && now - abr._bwSavedAt < BW_EVERY) return;
      var est = abr._bwEstimator;
      if (!est || (est.canEstimate && !est.canEstimate()) || !est.getEstimate) return;
      var bw = Math.round(est.getEstimate());
      if (!isFinite(bw) || bw <= 0) return;
      abr._bwSavedAt = now;
      localStorage.setItem(BW_KEY, String(bw));
    } catch (e) {}
  }

  function start(url, ok, fail, opts) {
    w.Unmute.load(function (Hls) {
      if (!Hls || !Hls.isSupported || !Hls.isSupported()) {
        if (fail) fail();
        return;
      }
      ok(Hls, makeAdblockLoaders(Hls, opts));
    }, fail);
  }

  w.Adblock = { onlyAds: onlyAds, needsBackup: needsBackup, filterVariantPlaylist: filterVariantPlaylist, lowLatency: lowLatency, segDuration: segDuration, isPromoted: isPromoted, startEstimate: startEstimate, makeAdblockLoaders: makeAdblockLoaders, start: start };
})(window);
