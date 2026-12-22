export type UiCueKind = 'send' | 'pop' | 'complete' | 'error';

const SOUND_PREF_KEY = 'trackasuwa.ai.soundEnabled';
const ENGINE_KEY = '__trackasuwaUiSoundEngine';

interface SoundEngine {
  ctx: AudioContext;
  noise: AudioBuffer;
}

function getEngine(): SoundEngine | null {
  const g = globalThis as unknown as Record<string, SoundEngine | undefined>;
  if (g[ENGINE_KEY]) {
    if (g[ENGINE_KEY].ctx.state === 'suspended') {
      void g[ENGINE_KEY].ctx.resume().catch(() => {});
    }
    return g[ENGINE_KEY];
  }
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  const AudioCtx = win.AudioContext ?? win.webkitAudioContext;
  if (!AudioCtx) return null;
  try {
    const ctx = new AudioCtx();
    const noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const data = noise.getChannelData(0);
    for (let i = 0; i < data.length; i += 1) {
      data[i] = Math.random() * 2 - 1;
    }
    const created: SoundEngine = { ctx, noise };
    g[ENGINE_KEY] = created;
    return created;
  } catch {
    return null;
  }
}

/**
 * Returns whether tactile AI UI sound cues are enabled (OFF by default).
 */
export function isSoundEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(SOUND_PREF_KEY) === 'true';
  } catch {
    return false;
  }
}

/**
 * Persists the user's preference for tactile AI UI sound cues.
 */
export function setSoundEnabled(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SOUND_PREF_KEY, enabled ? 'true' : 'false');
    if (enabled) {
      unlockUiSound();
    }
  } catch {
    // Ignore storage failures in restricted contexts
  }
}

/**
 * Unlocks or resumes the shared Web Audio context on user gesture.
 */
export function unlockUiSound(): void {
  try {
    getEngine();
  } catch {
    // Safe no-op in unsupported environments
  }
}

function playBellNote(
  ctx: AudioContext,
  freq: number,
  options: { at?: number; dur?: number; gain?: number; glide?: number; bell?: number } = {},
): void {
  const t = ctx.currentTime + 0.008 + (options.at ?? 0);
  const dur = options.dur ?? 0.22;
  const peak = options.gain ?? 0.05;
  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = 6500;
  filter.connect(ctx.destination);

  const env = ctx.createGain();
  env.gain.setValueAtTime(0.0001, t);
  env.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + 0.006);
  env.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  env.connect(filter);

  const osc = ctx.createOscillator();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(freq, t);
  if (options.glide) {
    osc.frequency.exponentialRampToValueAtTime(options.glide, t + dur * 0.65);
  }
  osc.connect(env);
  osc.start(t);
  osc.stop(t + dur + 0.04);

  const bell = options.bell ?? 0.22;
  if (bell > 0) {
    const partialEnv = ctx.createGain();
    partialEnv.gain.setValueAtTime(0.0001, t);
    partialEnv.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak * bell), t + 0.003);
    partialEnv.gain.exponentialRampToValueAtTime(0.0001, t + dur * 0.42);
    partialEnv.connect(filter);

    const partial = ctx.createOscillator();
    partial.type = 'sine';
    partial.frequency.setValueAtTime(freq * 2.76, t);
    if (options.glide) {
      partial.frequency.exponentialRampToValueAtTime(options.glide * 2.76, t + dur * 0.65);
    }
    partial.connect(partialEnv);
    partial.start(t);
    partial.stop(t + dur * 0.42 + 0.04);
  }
}

function playAirWhoosh(ctx: AudioContext, noise: AudioBuffer, volume: number): void {
  const t = ctx.currentTime + 0.008;
  const dur = 0.26;
  const src = ctx.createBufferSource();
  src.buffer = noise;

  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.Q.value = 1.1;
  bp.frequency.setValueAtTime(620, t);
  bp.frequency.exponentialRampToValueAtTime(2100, t + dur);

  const env = ctx.createGain();
  const peak = 0.04 * volume;
  env.gain.setValueAtTime(0.0001, t);
  env.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + dur * 0.35);
  env.gain.exponentialRampToValueAtTime(0.0001, t + dur);

  src.connect(bp).connect(env).connect(ctx.destination);
  src.start(t, Math.random() * 0.25);
  src.stop(t + dur + 0.04);
}

/**
 * Plays a synthesized tactile Web Audio micro-sound cue.
 * Off by default; safe no-op in SSR, jsdom, or when AudioContext is unavailable.
 */
export function playUiCue(
  kind: UiCueKind,
  options: { enabled?: boolean; volume?: number } = {},
): void {
  const active = options.enabled ?? isSoundEnabled();
  if (!active) return;
  const volume = Math.max(0, Math.min(1, options.volume ?? 0.8));
  if (volume <= 0) return;

  try {
    const engine = getEngine();
    if (!engine || engine.ctx.state !== 'running') return;
    const { ctx, noise } = engine;

    switch (kind) {
      case 'send':
        playAirWhoosh(ctx, noise, volume);
        playBellNote(ctx, 988, { dur: 0.18, gain: 0.045 * volume, at: 0.04, bell: 0.25 });
        break;
      case 'pop':
        playBellNote(ctx, 880, { dur: 0.14, gain: 0.04 * volume, glide: 1040, bell: 0.35 });
        break;
      case 'complete':
        playBellNote(ctx, 1319, { dur: 0.32, gain: 0.04 * volume, bell: 0.45 });
        break;
      case 'error':
        playBellNote(ctx, 320, { dur: 0.14, gain: 0.045 * volume, glide: 240, bell: 0.1 });
        break;
    }
  } catch {
    // Never allow audio failures to interfere with UI flow
  }
}
