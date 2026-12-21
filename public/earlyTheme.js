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
    var scheme = (
      s === 'origin' ||
      s === 'lime' ||
      s === 'soft-rose' ||
      s === 'christmas' ||
      s === 'retro' ||
      s === 'arcade' ||
      s === 'polished'
    ) ? s : 'polished';
    var root = document.documentElement;
    root.setAttribute('data-color-scheme', scheme);
    var meta = document.querySelector('meta[name="theme-color"]');
    var lightColors = {
      polished: '#047857',
      origin: '#4347b5',
      lime: '#3f6212',
      'soft-rose': '#be185d',
      christmas: '#b91c1c',
      retro: '#000080',
      arcade: '#1d4ed8',
    };
    var darkColors = {
      polished: '#0a0f0d',
      origin: '#0c0e14',
      lime: '#0a0e07',
      'soft-rose': '#130d11',
      christmas: '#08120e',
      retro: '#08100a',
      arcade: '#0d0b1a',
    };
    if (meta) meta.setAttribute('content', t === 'dark' ? darkColors[scheme] : lightColors[scheme]);
    try {
      if (sessionStorage.getItem('cz-boot-seen') === '1') {
        root.setAttribute('data-boot-seen', 'true');
      }
    } catch (e3) {}
    var rawSettings = localStorage.getItem('cz-settings-v2');
    if (rawSettings) {
      var parsed = JSON.parse(rawSettings);
      var app = parsed && parsed.appearance;
      if (app && typeof app === 'object') {
        var layout = app.navLayout === 'vertical' ? 'vertical' : 'horizontal';
        var side = app.navSide === 'right' ? 'right' : 'left';
        root.setAttribute('data-nav-layout', layout);
        root.setAttribute('data-nav-side', side);
        if (app.navCollapsed === true) root.setAttribute('data-nav-collapsed', 'true');
        if (app.navExpandOnHover === true) root.setAttribute('data-nav-expand-on-hover', 'true');
        if (app.zenCompactChrome === true) root.setAttribute('data-zen-compact', 'true');
        root.setAttribute('data-theme-effects', app.themeEffects === false ? 'false' : 'true');
        root.setAttribute('data-mobile-scroll-compact', app.mobileScrollCompact === false ? 'false' : 'true');
        root.style.setProperty('--cz-sidebar-w', layout === 'vertical' ? (app.navCollapsed === true ? '68px' : '228px') : '0px');
      }
    }
  } catch (e) {}
})();
