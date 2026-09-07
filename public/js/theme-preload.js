// theme-preload.js — applies the saved theme before first paint.
//
// Borrowed from BookWare, where this file owns the brightness → colour maths.
// Loaded as a plain blocking <script src> in <head> (no defer/async) so it runs
// before the body is painted, and kept in a file rather than inline so a strict
// Content-Security-Policy (script-src 'self') does not silently skip it.
//
// ─── THIS FILE OWNS THE BRIGHTNESS → COLOR MATH ─────────────────────────────
// computeThemeVars() is exported on window.OpenPlanTheme and is the ONE
// definition of it. theme.js calls this same function when the slider moves.
// It used to be duplicated in BookWare, the copies drifted, and that is how a
// light theme shipped whose text was lighter than its own background. A plain
// <script> cannot be an ES module (modules are deferred, which defeats the
// point of running before paint), so this is the direction the sharing goes.
(function () {
  function lerp(a, b, t) { return a + (b - a) * t; }
  function clamp(v) { return Math.max(0, Math.min(255, Math.round(v))); }
  function hex(v) { v = clamp(v); return '#' + v.toString(16).padStart(2, '0').repeat(3); }

  // ── Contrast helpers (WCAG relative luminance, and its inverse) ───────────
  function chanToLum(v) {
    var c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  function lumToChan(L) {
    L = Math.min(Math.max(L, 0), 1);
    var c = L <= 0.0031308 ? L * 12.92 : 1.055 * Math.pow(L, 1 / 2.4) - 0.055;
    return c * 255;
  }

  /** The grey that hits `ratio` against background `bgV`, placed on the dark
   *  side of it when `darkSide`, the light side otherwise. Clamps to pure
   *  black/white when the ratio simply is not reachable — which is what happens
   *  around the middle of the slider, where the background is mid-grey and
   *  NOTHING contrasts well with it. */
  function forContrast(bgV, ratio, darkSide) {
    var Lbg = chanToLum(bgV);
    var L = darkSide ? (Lbg + 0.05) / ratio - 0.05
                     : (Lbg + 0.05) * ratio - 0.05;
    return clamp(lumToChan(L));
  }

  /** Every colour the brightness slider controls, for slider value 0-100.
   *
   *  The three text tones are derived from a target contrast ratio against the
   *  ACTUAL background, not from fixed hex values — the light-theme block in
   *  app.css pins --text-2/--text-3 to greys chosen for a pure white page, but
   *  this slider puts the background anywhere from mid-grey to white. */
  function computeThemeVars(val) {
    var t = val / 100;
    var base = lerp(0, 255, t);
    var offAlt = lerp(16, -8, t);
    // Clamped: the offset drives this below 0 at the bottom of the slider, and
    // a negative fed to Math.pow(x, 1.5) below is NaN, which silently poisons
    // the whole theme.
    var card = clamp(base + lerp(-8, 8, t));

    // data-theme still flips at 50 — that governs the LIGHT/DARK look of
    // borders, hovers and shadows, and is a deliberate design switch.
    var light = val >= 50;

    // Text polarity, however, is decided by the background itself, not by that
    // flag. The point where dark text starts beating light text is a background
    // of ~#757575, i.e. slider ~46; tying the two together left a 46-50 band
    // insisting on light text over an already-light grey.
    var Lcard  = chanToLum(card);
    var vsWhite = 1.05 / (Lcard + 0.05);
    var vsBlack = (Lcard + 0.05) / 0.05;
    var darkText = vsBlack >= vsWhite;

    // Primary text aims high, then is held to a floor/ceiling so dark mode
    // still reads near-white and light mode near-black.
    var textV = forContrast(card, 13, darkText);
    textV = darkText ? Math.min(textV, 30) : Math.max(textV, 235);

    // Secondary/muted tones, held back so they never out-contrast the primary
    // text. Near the tie point all three converge: there is no headroom left
    // for a hierarchy, and legibility wins.
    var t2 = forContrast(card, 7.2, darkText);
    var t3 = forContrast(card, 4.9, darkText);
    if (darkText) {
      t2 = Math.max(t2, textV);
      t3 = Math.max(t3, t2);
    } else {
      t2 = Math.min(t2, textV);
      t3 = Math.min(t3, t2);
    }

    // Chromatic tokens. --accent and friends stay the RAW palette hue so fills,
    // buttons and badges keep the brand colour at full saturation. Only the
    // -text variants are contrast-corrected, via oklch lightness in app.css.
    //
    // Lightness is derived, not fitted: for a grey, Oklab lightness is very
    // close to the cube root of relative luminance, so work out the grey that
    // would hit the target ratio and take that grey's lightness.
    var hueL = Math.cbrt(chanToLum(forContrast(card, 7.2, darkText)));

    // Chroma has to give way near the tie point. A saturated hue cannot reach
    // the luminance of white or black — push crimson to lightness 1 and it
    // becomes pale peach, not white. As headroom shrinks, so does chroma.
    var headroom = Math.max(vsWhite, vsBlack);
    var hueC = headroom >= 8.5
      ? 1
      : Math.max(0.05, (headroom - 4.5) / (8.5 - 4.5));

    return {
      '--bg': hex(base),
      '--bg-card': hex(card),
      '--bg-inset': hex(base + lerp(-14, 12, t)),
      '--border': hex(base + offAlt * 0.6),
      '--text': hex(textV),
      '--text-2': hex(t2),
      '--text-3': hex(t3),
      '--hue-l': hueL.toFixed(3),
      '--hue-c': hueC.toFixed(3),
      light: light,
    };
  }

  /** Points <meta name="theme-color"> at the palette the slider just produced,
   *  so an installed app does not sit under a status bar from the other theme.
   *  Called here (before first paint) and from theme.js on every slider move. */
  function setThemeColor(vars) {
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', vars['--bg']);
  }

  window.OpenPlanTheme = {
    computeThemeVars: computeThemeVars,
    setThemeColor: setThemeColor,
  };

  // ── Apply the saved theme now, before paint ──────────────────────────────
  var val = parseInt(localStorage.getItem('openplan-brightness') || '18', 10);
  if (isNaN(val)) val = 18;

  var vars = computeThemeVars(val);
  var r = document.documentElement;
  for (var k in vars) {
    if (k.charAt(0) === '-') r.style.setProperty(k, vars[k]);
  }
  if (vars.light) r.setAttribute('data-theme', 'light');
  setThemeColor(vars);

  var color = localStorage.getItem('openplan-color');
  if (color && color !== 'crimson') r.setAttribute('data-color', color);

  var btnsize = localStorage.getItem('openplan-btnsize');
  if (btnsize && btnsize !== 'medium') r.setAttribute('data-btnsize', btnsize);

  // Restoring a stored session is asynchronous, so a returning user would
  // otherwise be shown a "Continue with Google" screen for a moment on every
  // single load — persistent auth that visibly asks you to sign in again is
  // not persistent as far as anyone can tell. This flag, written by auth.js,
  // swaps the sign-in card for a spinner until Firebase has answered. It is
  // only a hint: auth.js clears it either way, so a stale flag costs one
  // spinner, never a missing sign-in button.
  if (localStorage.getItem('openplan-session')) r.setAttribute('data-returning', '1');
})();
