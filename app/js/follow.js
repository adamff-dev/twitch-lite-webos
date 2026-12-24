/* Botón Seguir / Dejar de seguir (panel del reproductor y vista de un canal). La API pública de Twitch no permite seguir canales:
   usa el GraphQL privado, así que solo aparece con la sesión del cliente de la app de TV (ver config.js). */
(function (w) {
  'use strict';
  var CONFIRM_MS = 4000;     // dejar de seguir pide una segunda pulsación en este tiempo (se perdería la antigüedad del seguimiento)
  var ctls = [];

  // btn: elemento del botón; flash(texto, ms): aviso de esa pantalla; changed(): opcional, tras seguir o dejar de seguir desde cualquier botón.
  function control(btn, flash, changed) {
    var c = { login: '', name: '', id: '', on: false, busy: false, armed: 0 };
    c.render = function () { btn.textContent = I18n.t(c.on ? 'follow.unfollow' : 'follow.follow'); };
    c.changed = changed;
    // Canal del botón ('' = ninguno). Queda oculto hasta saber si se sigue o no.
    c.set = function (login, name) {
      var seq = c.seq = (c.seq || 0) + 1;
      c.login = login || ''; c.name = name || c.login; c.id = ''; c.busy = false; c.armed = 0;
      btn.hidden = true;
      if (!c.login || !Auth.tvSession()) return;
      Auth.followState(c.login).then(function (s) {
        if (seq !== c.seq || !s) return;
        c.id = s.id; c.on = s.on;
        c.render();
        btn.hidden = false;
      }, function () {});
    };
    c.toggle = function () {
      if (!c.id || c.busy) return;
      var seq = c.seq, want = !c.on, login = c.login, name = c.name;
      if (!want && Date.now() - c.armed > CONFIRM_MS) {
        c.armed = Date.now();
        flash(I18n.t('follow.confirm', { name: name }), CONFIRM_MS);
        return;
      }
      c.armed = 0; c.busy = true;
      Auth.setFollow(c.id, want).then(function () {
        if (seq === c.seq) { c.busy = false; flash(I18n.t(want ? 'follow.done' : 'follow.undone', { name: name }), 2500); }
        ctls.forEach(function (o) {
          if (o.login === login) { o.on = want; o.render(); }
          if (o.changed) o.changed();
        });
      }, function (e) {
        if (seq === c.seq) c.busy = false;
        flash(I18n.t('follow.failed', { msg: e.message }), 4000);
      });
    };
    ctls.push(c);
    return c;
  }

  I18n.onChange(function () { ctls.forEach(function (c) { c.render(); }); });
  w.Follow = { control: control };
})(window);
