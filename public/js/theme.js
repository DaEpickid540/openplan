// theme.js — brightness / accent / preset theme controls.
// Borrowed from BookWare's theme module, minus the parts that only made sense
// for a Firestore-backed app.

export const BRIGHTNESS_KEY = 'openplan-brightness';
export const COLOR_KEY      = 'openplan-color';
export const PRESET_KEY     = 'openplan-preset';
export const BTNSIZE_KEY    = 'openplan-btnsize';

export const THEME_PRESETS = {
  midnight:  { brightness: 5,  color: 'crimson'  },
  night:     { brightness: 18, color: 'crimson'  },
  dusk:      { brightness: 32, color: 'sunset'   },
  ash:       { brightness: 52, color: 'slate'    },
  moss:      { brightness: 62, color: 'forest'   },
  parchment: { brightness: 72, color: 'sunset'   },
  snow:      { brightness: 95, color: 'ocean'    },
};

/** The brightness → colour maths lives in theme-preload.js, which the page
 *  loads as a blocking script before this module runs. See the header there for
 *  why the definition sits in that file and not this one.
 *
 *  Do NOT reimplement it here. It used to exist in both places in BookWare, the
 *  two copies drifted, and that is precisely how a light theme shipped whose
 *  muted text was lighter than the background it sat on. */
function brightnessToVars(val) {
  const compute = window.OpenPlanTheme?.computeThemeVars;
  if (!compute) {
    // Loud, but not fatal: without the vars the page falls back to the static
    // palette in app.css, which is a perfectly usable dark theme.
    console.error('[theme] theme-preload.js did not load — brightness disabled. It must be a blocking <script src> in <head>, before this module.');
    return null;
  }
  return compute(val);
}

export function brightnessLabel(val) {
  if (val <= 8)  return 'Pitch Black';
  if (val <= 22) return 'Dark';
  if (val <= 38) return 'Dim';
  if (val <= 48) return 'Mid Dark';
  if (val <= 52) return 'Mid';
  if (val <= 62) return 'Mid Light';
  if (val <= 78) return 'Light';
  if (val <= 92) return 'Bright';
  return 'Pure White';
}

export function applyBrightness(val) {
  const vars = brightnessToVars(val);
  const html = document.documentElement;
  // `vars` also carries a non-CSS `light` flag; only the custom properties go
  // onto the element.
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      if (k.startsWith('--')) html.style.setProperty(k, v);
    }
    window.OpenPlanTheme?.setThemeColor(vars);
  }
  if (val >= 50) {
    html.setAttribute('data-theme', 'light');
    html.style.setProperty('color-scheme', 'light');
  } else {
    html.removeAttribute('data-theme');
    html.style.setProperty('color-scheme', 'dark');
  }
  const label = document.getElementById('brightnessLabel');
  if (label) label.textContent = brightnessLabel(val);
}

export function applyColor(color) {
  const html = document.documentElement;
  if (!color || color === 'crimson') html.removeAttribute('data-color');
  else                               html.setAttribute('data-color', color);
  document.querySelectorAll('.color-swatch').forEach(s => {
    const active = s.dataset.color === (color || 'crimson');
    s.classList.toggle('active', active);
    s.setAttribute('aria-pressed', String(active));
  });
}

export function applyButtonSize(size) {
  const html = document.documentElement;
  if (!size || size === 'medium') html.removeAttribute('data-btnsize');
  else                            html.setAttribute('data-btnsize', size);
  document.querySelectorAll('.btnsize-opt').forEach(b => {
    const active = b.dataset.size === (size || 'medium');
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
}

export function applyPreset(name) {
  const preset = THEME_PRESETS[name];
  if (!preset) return;
  applyBrightness(preset.brightness);
  applyColor(preset.color);
  localStorage.setItem(BRIGHTNESS_KEY, String(preset.brightness));
  localStorage.setItem(COLOR_KEY,      preset.color);
  localStorage.setItem(PRESET_KEY,     name);
  const slider = document.getElementById('brightnessSlider');
  if (slider) slider.value = preset.brightness;
  markActivePreset(name);
}

function markActivePreset(name) {
  document.querySelectorAll('.theme-preset').forEach(p => {
    const active = p.dataset.preset === name;
    p.classList.toggle('active', active);
    p.setAttribute('aria-pressed', String(active));
  });
}

/** Wires the settings-page controls and applies what was saved. */
export function initTheme() {
  const savedBrightness = parseInt(localStorage.getItem(BRIGHTNESS_KEY) ?? '18', 10);
  const savedColor      = localStorage.getItem(COLOR_KEY) || 'crimson';
  const savedPreset     = localStorage.getItem(PRESET_KEY) || 'night';
  const savedBtnSize    = localStorage.getItem(BTNSIZE_KEY) || 'medium';

  applyBrightness(isNaN(savedBrightness) ? 18 : savedBrightness);
  applyColor(savedColor);
  applyButtonSize(savedBtnSize);
  markActivePreset(savedPreset);

  const slider = document.getElementById('brightnessSlider');
  if (slider) {
    slider.value = String(isNaN(savedBrightness) ? 18 : savedBrightness);
    slider.addEventListener('input', () => {
      const v = parseInt(slider.value, 10);
      applyBrightness(v);
      localStorage.setItem(BRIGHTNESS_KEY, String(v));
      // A manual move no longer matches whichever preset was picked.
      localStorage.removeItem(PRESET_KEY);
      markActivePreset('');
    });
  }

  document.querySelectorAll('.color-swatch').forEach(sw => {
    sw.addEventListener('click', () => {
      const c = sw.dataset.color || 'crimson';
      applyColor(c);
      localStorage.setItem(COLOR_KEY, c);
      localStorage.removeItem(PRESET_KEY);
      markActivePreset('');
    });
  });

  document.querySelectorAll('.theme-preset').forEach(p => {
    p.addEventListener('click', () => applyPreset(p.dataset.preset));
  });

  document.querySelectorAll('.btnsize-opt').forEach(btn => {
    btn.addEventListener('click', () => {
      const size = btn.dataset.size || 'medium';
      applyButtonSize(size);
      localStorage.setItem(BTNSIZE_KEY, size);
    });
  });
}
