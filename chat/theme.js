/* Specify. theme switcher: Retro pixel (default) or Nord.
   Saves the choice in this browser only and applies it before first paint. */
(function () {
  var KEY = 'specify-theme';
  var root = document.documentElement;

  function current() {
    var t = root.getAttribute('data-theme');
    return (t === 'nord' || t === 'dark') ? 'nord' : 'retro';
  }

  function syncControls() {
    var theme = current();
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'nord' ? '#242933' : '#cbc2aa');
    var radio = document.querySelector('input[name="theme"][value="' + theme + '"]');
    if (radio) radio.checked = true;
  }

  function apply(theme) {
    if (theme === 'nord') root.setAttribute('data-theme', 'nord');
    else if (theme === 'retro') root.removeAttribute('data-theme');
    syncControls();
  }

  var saved = null;
  try { saved = localStorage.getItem(KEY); } catch (e) { /* storage blocked */ }
  if (saved) apply(saved);

  // Once the page exists, only update the radios. Never override a theme
  // that app.js may have set in the meantime.
  document.addEventListener('DOMContentLoaded', syncControls);

  document.addEventListener('change', function (e) {
    var t = e.target;
    if (!t || t.name !== 'theme') return;
    saved = t.value;
    try { localStorage.setItem(KEY, saved); } catch (err) { /* storage blocked */ }
    apply(saved);
  });
})();
