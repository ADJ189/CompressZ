/**
 * earlyTheme.js — Synchronous, render-blocking theme bootstrap.
 * Runs in <head> before stylesheets or DOM elements are painted to prevent
 * any flash of light theme when dark mode is preferred or configured.
 * Complies with strict CSP script-src 'self'.
 */
(function () {
  try {
    var p = localStorage.getItem('theme');
    var m = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    var t = (p === 'light' || p === 'dark') ? p : (m ? 'dark' : 'light');
    document.documentElement.setAttribute('data-theme', t);
    var s = localStorage.getItem('cz-color-scheme');
    if (s === 'blood-moon') {
      s = 'soft-rose';
      try { localStorage.setItem('cz-color-scheme', 'soft-rose'); } catch (e2) {}
    }
    var scheme = (s === 'origin' || s === 'lime' || s === 'soft-rose' || s === 'polished') ? s : 'polished';
    document.documentElement.setAttribute('data-color-scheme', scheme);
    var meta = document.querySelector('meta[name="theme-color"]');
    var lightColors = { polished: '#059669', origin: '#5b5fc7', lime: '#3f6212', 'soft-rose': '#d63864' };
    var darkColors = { polished: '#0c0c0f', origin: '#0c0c0f', lime: '#090c06', 'soft-rose': '#121012' };
    if (meta) meta.setAttribute('content', t === 'dark' ? darkColors[scheme] : lightColors[scheme]);
  } catch (e) {}
})();
