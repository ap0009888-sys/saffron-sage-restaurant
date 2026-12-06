// Sound + flash alerts shared by the kitchen board and the owner dashboard.
// Chimes are synthesised with the Web Audio API, so there are no audio files to
// host or preload — the first tap on the page unlocks the browser's audio.

const STORAGE_KEY = 'ss-sound-alerts';
const AudioContextCtor =
  typeof window === 'undefined' ? null : window.AudioContext || window.webkitAudioContext;

let context = null;
let enabled = readPreference();
let armed = false;

function readPreference() {
  try {
    return localStorage.getItem(STORAGE_KEY) !== 'off';
  } catch {
    return true;
  }
}

function writePreference(value) {
  try {
    localStorage.setItem(STORAGE_KEY, value ? 'on' : 'off');
  } catch {
    /* private mode: the choice simply does not persist */
  }
}

export function soundIsLive() {
  return armed && enabled;
}

function armAudio() {
  if (!AudioContextCtor) return false;
  if (!context) {
    try {
      context = new AudioContextCtor();
    } catch {
      context = null;
    }
  }
  if (!context) return false;
  if (context.state === 'suspended') context.resume().catch(() => {});
  armed = true;
  updateToggle();
  return true;
}

function tone(frequency, at, duration, peak, type = 'sine') {
  if (!context) return;
  const oscillator = context.createOscillator();
  const gain = context.createGain();

  oscillator.type = type;
  oscillator.frequency.setValueAtTime(frequency, at);
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(peak, at + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + duration);

  oscillator.connect(gain).connect(context.destination);
  oscillator.start(at);
  oscillator.stop(at + duration + 0.03);
}

// Kitchen: two rising notes. Counter: three notes, a touch lower and slower, so
// staff can tell a new food order from a table calling for service.
const PATTERNS = {
  order: [
    { frequency: 987.77, offset: 0 },
    { frequency: 1318.51, offset: 0.19 },
  ],
  service: [
    { frequency: 659.25, offset: 0 },
    { frequency: 880, offset: 0.17 },
    { frequency: 1108.73, offset: 0.34 },
  ],
};

export function playChime(kind = 'order') {
  if (!enabled || !armed || !context) return false;
  if (context.state === 'suspended') context.resume().catch(() => {});

  const pattern = PATTERNS[kind] ?? PATTERNS.order;
  const start = context.currentTime + 0.02;
  for (const step of pattern) {
    tone(step.frequency, start + step.offset, 0.55, 0.18);
    tone(step.frequency * 2, start + step.offset, 0.32, 0.05, 'triangle');
  }
  return true;
}

function updateToggle() {
  const button = document.querySelector('#sound-toggle');
  if (!button) return;

  const live = armed && enabled;
  button.classList.toggle('is-off', armed && !enabled);
  button.setAttribute('aria-pressed', String(live));
  button.textContent = !armed
    ? '🔔 Enable Audio'
    : enabled
      ? '🔔 Sound Alerts: ON'
      : '🔕 Sound Alerts: OFF';
  button.title = live ? 'Click to mute the chime' : 'Click to hear a chime when something needs you';
}

export function wireSoundAlerts() {
  const button = document.querySelector('#sound-toggle');
  if (button) {
    button.addEventListener('click', () => {
      if (!armed) {
        if (armAudio()) {
          enabled = true;
          writePreference(true);
          updateToggle();
          playChime('order');
        }
        return;
      }
      enabled = !enabled;
      writePreference(enabled);
      updateToggle();
      if (enabled) playChime('order');
    });
  }

  const close = document.querySelector('#flash-close');
  if (close) close.addEventListener('click', dismissFlash);

  updateToggle();

  // The preference survives reloads, but a browser only allows audio after a
  // gesture — so arm silently on the first tap or keypress of the shift.
  if (enabled) {
    const unlock = () => {
      armAudio();
      document.removeEventListener('pointerdown', unlock);
      document.removeEventListener('keydown', unlock);
    };
    document.addEventListener('pointerdown', unlock, { once: true });
    document.addEventListener('keydown', unlock, { once: true });
  }
}

export function dismissFlash() {
  const banner = document.querySelector('#flash-banner');
  if (banner) {
    banner.hidden = true;
    banner.classList.remove('is-live');
  }
  document.body.classList.remove('flash-active');
}

export function flashBanner({ title, detail = '', tone: kind = 'order', ms = 9000 } = {}) {
  const banner = document.querySelector('#flash-banner');
  if (!banner) return;

  const titleEl = banner.querySelector('#flash-title');
  const detailEl = banner.querySelector('#flash-detail');
  const icon = banner.querySelector('#flash-icon');

  if (titleEl) titleEl.textContent = title;
  if (detailEl) {
    detailEl.textContent = detail;
    detailEl.hidden = !detail;
  }
  if (icon) icon.textContent = kind === 'service' ? '🛎️' : '🍽️';

  banner.classList.remove('is-live', 'order', 'service');
  banner.hidden = false;
  // Restart the animation even when two alerts land back to back.
  void banner.offsetWidth;
  banner.classList.add('is-live', kind);
  document.body.classList.add('flash-active');

  clearTimeout(flashBanner.timer);
  flashBanner.timer = setTimeout(dismissFlash, ms);
}
