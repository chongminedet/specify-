/* Specify. theme: light (default) or dark — one button, saved in this
   browser only and applied before first paint so there is no flash.
   dark = data-theme="dark" (the Nord palette in style.css). */
(function () {
  var KEY = 'specify-theme';
  var root = document.documentElement;

  function isDark() {
    return root.getAttribute('data-theme') === 'dark';
  }

  function sync() {
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', isDark() ? '#242933' : '#cbc2aa');
    var btn = document.getElementById('themeBtn');
    var sun = document.getElementById('themeIconLight');
    var moon = document.getElementById('themeIconDark');
    if (btn) {
      btn.title = isDark() ? 'Switch to light mode' : 'Switch to dark mode';
      btn.setAttribute('aria-label', btn.title);
      btn.setAttribute('aria-pressed', String(isDark()));
    }
    // Sun icon when it is light (click -> dark), moon icon when it is dark.
    if (sun) sun.hidden = isDark();
    if (moon) moon.hidden = !isDark();
  }

  function apply(theme) {
    if (theme === 'dark') root.setAttribute('data-theme', 'dark');
    else root.removeAttribute('data-theme');
    sync();
  }

  // Restore the saved choice before first paint (no flash of wrong theme).
  var saved = null;
  try { saved = localStorage.getItem(KEY); } catch (e) { /* storage blocked */ }
  if (saved === 'dark' || saved === 'light') apply(saved);

  document.addEventListener('DOMContentLoaded', function () {
    sync();
    var btn = document.getElementById('themeBtn');
    if (btn) {
      btn.addEventListener('click', function () {
        var next = isDark() ? 'light' : 'dark';
        try { localStorage.setItem(KEY, next); } catch (e) { /* storage blocked */ }
        apply(next);
      });
    }
  });
})();
