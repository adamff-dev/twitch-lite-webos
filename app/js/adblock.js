/* Bloqueo de anuncios en un directo: reproduce por MSE (hls.js, el mismo que usa unmute.js) y quita de la lista de medios
   los segmentos de publicidad que Twitch inserta en ella ("stitched ads").
   Un segmento es anuncio si su EXTINF trae un título distinto de "live" (los anuncios llevan el del anunciante) y los
   #EXT-X-DATERANGE de clase "stitched-ad" se descartan. Al empezar un anuncio la lista trae los últimos segmentos de la
   emisión seguidos de los del anunciante (y luego solo los del anunciante): quitarlos dejaría al reproductor sin datos en
   cuanto agotase los primeros, así que en cuanto aparece un segmento de anuncio tras uno de la emisión se pide la lista del
   mismo canal con otro tipo de reproductor
   (el reproductor la da el callback opts.backup), que Twitch sirve sin anuncios. Si no hay respaldo, o falla, se devuelve la
   lista original para no dejar el reproductor sin datos: ese anuncio suena y se avisa con opts.onLeak (ads.js lo silencia).
   Antes de dejar pasar un anuncio se reutiliza la última lista limpia de esa misma URL (STALE_MS como mucho): hls.js ve una
   lista sin novedades y vuelve a pedirla en unos segundos (otro intento del respaldo) en vez de recibir los segmentos del anuncio. */
(function (w) {
  'use strict';

  function isAdTitle(t) { return !!t && t !== 'live'; }

  // true si la lista tiene segmentos de anuncio y ninguno de la emisión
  function onlyAds(text) {
    var re = /^#EXTINF:[\d.]+,?(.*)$/gm, m, ads = 0, live = 0;
    while ((m = re.exec(String(text)))) { if (isAdTitle(m[1].replace(/\r$/, ''))) ads++; else live++; }
    return ads > 0 && live === 0;
  }

  // true si hay anuncio tras algún segmento de la emisión (empieza un anuncio: los segmentos de la emisión se agotan enseguida
  // y el reproductor se quedaría sin datos) o si todo es anuncio. Con los anuncios solo al principio (el anuncio acaba) basta
  // quitarlos.
  function needsBackup(text) {
    var re = /^#EXTINF:[\d.]+,?(.*)$/gm, m, ads = 0, seenLive = false, lateAd = false;
    while ((m = re.exec(String(text)))) {
      if (isAdTitle(m[1].replace(/\r$/, ''))) { ads++; if (seenLive) lateAd = true; } else seenLive = true;
    }
    return ads > 0 && (lateAd || !seenLive);
  }

  function filterVariantPlaylist(text) {
    var lines = String(text).split(/\r?\n/);
    var out = [], removed = 0, kept = 0, lead = 0, i = 0, l, m;
    while (i < lines.length) {
      l = lines[i];
      if (l.indexOf('#EXT-X-DATERANGE:') === 0 && /stitched-ad/i.test(l)) { i++; continue; }
      if (l.indexOf('#EXTINF:') === 0) {
        m = /^#EXTINF:([\d.]+),?(.*)$/.exec(l);
        i++;
        if (m && isAdTitle(m[2])) {
          removed++;
          if (!kept) lead++;                                           // anuncio al principio: la secuencia avanza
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
    var lines = String(text).split(/\r?\n/), out = [], dur = '', last = '', i, l, m;
    for (i = 0; i < lines.length; i++) {
      l = lines[i];
      if (l.indexOf('#EXT-X-START:') === 0) continue;
      if ((m = /^#EXTINF:([\d.]+),?(.*)$/.exec(l))) { dur = m[1]; last = m[2]; }
      out.push(l);
    }
    if (last === 'live' && dur) {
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

  var STALE_MS = 15000;   // cuánto tiempo se puede repetir la última lista limpia mientras el respaldo falla

  function makeAdblockLoaders(Hls, opts) {
    opts = opts || {};
    var clean = {};       // url de la lista de medios -> { text, at }: última lista sin anuncios entregada a hls.js
    var Base = Hls && Hls.DefaultConfig && Hls.DefaultConfig.loader;

    function Playlist(config) { if (Base) Base.call(this, config); }
    Playlist.prototype = Object.create(Base ? Base.prototype : {});
    Playlist.prototype.constructor = Playlist;
    Playlist.prototype.load = function (context, config, callbacks) {
      var cb = {
        onSuccess: function (response, stats, ctx, xhr) {
          var txt = response && response.data;
          var stale = false;   // se entrega la lista limpia de antes: no cuenta como nueva
          function pass() {
            if (typeof response.data === 'string' && response.data.indexOf('#EXT-X-STREAM-INF') < 0) {
              try { if (!stale && response.data.indexOf('#EXTINF:') >= 0 && !needsBackup(response.data)) clean[context.url] = { text: response.data, at: Date.now() }; } catch (e) {}
              try { response.data = lowLatency(response.data); } catch (e) {}
              // antes de entregarla: hls.js calcula la posición de arranque al procesar esta lista
              if (opts.onSegDur) { try { var sd = segDuration(response.data); if (sd) opts.onSegDur(sd); } catch (e) {} }
            }
            if (callbacks.onSuccess) callbacks.onSuccess(response, stats, ctx, xhr);
          }
          if (typeof txt === 'string' && txt.indexOf('#EXTM3U') === 0 && txt.indexOf('#EXT-X-STREAM-INF') < 0) {
            var all = false, need = false;
            try { all = onlyAds(txt); need = needsBackup(txt); } catch (e) {}
            if (need && opts.backup) {
              opts.backup(function (fresh) {
                var good = typeof fresh === 'string' && fresh.indexOf('#EXTINF:') >= 0 && !needsBackup(fresh) && !onlyAds(fresh);
                var last = clean[context.url];
                if (good) { try { response.data = filterVariantPlaylist(fresh); } catch (e) { response.data = fresh; } }   // quita restos de anuncio al principio
                else if (all && last && Date.now() - last.at < STALE_MS) { response.data = last.text; stale = true; }   // sin novedades: no se deja pasar el anuncio
                else if (all) { if (opts.onLeak) opts.onLeak(); }
                else { try { response.data = filterVariantPlaylist(txt); } catch (e) {} }
                pass();
              });
              return;
            }
            if (all && opts.onLeak) opts.onLeak();
            try { response.data = filterVariantPlaylist(txt); } catch (e) {}
          }
          pass();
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
