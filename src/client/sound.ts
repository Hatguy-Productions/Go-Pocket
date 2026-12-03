import { pkey } from "./profile.js";
// Stone sounds.
//
// If a real recording exists at public/sounds/stone.(wav|mp3|ogg), it's used,
// with a slight random pitch change on each move so repeats don't sound robotic.
//
// Otherwise the sound is synthesized with the Web Audio API, modeled on a slate
// or shell stone on a wooden board. Players describe the ideal as a crisp
// "click" with a little ring: not a dull thud (soft wood) and not a metallic
// "clink" (very hard wood). So it has three layers:
//   1. contact click: a few milliseconds of bright filtered noise (the stone striking)
//   2. board "tock": a short wooden resonance with slightly inharmonic overtones,
//      in the upper-mid range, decaying quickly so it never rings like metal
//   3. a touch of short room reverb, for the "certain reverberation" players like

/** Everything adjustable about the synthesized stone sound. */
export interface SoundSettings {
  /** Overall volume. */
  volume: number;
  /** Overall pitch (1 = the original design). */
  pitch: number;
  /** How much higher the main hit is than the bounces. */
  mainPitch: number;
  /** Softness of the main hit (0 = sharp, 1 = very soft). */
  softness: number;
  /** Wooden body of the main hit (lower = lighter, more delicate). */
  body: number;
  /** Low "weight" of a thick board. Too much becomes a thud. */
  weight: number;
  /** Overall length (lower = shorter, tighter). */
  length: number;
  /** Loudness of the bounce after the main hit (0 = no bounce). */
  bounce: number;
  /** Softness of the bounces. */
  bounceSoftness: number;
  /** How smoothly the bounces blend together (0 = separate taps). */
  smoothness: number;
  /** Room echo. */
  room: number;
}

/** The sound as tuned together, step by step. */
export const DEFAULT_SOUND: SoundSettings = {
  volume: 0.98, pitch: 0.984, mainPitch: 1.1025, softness: 0.3, body: 0.65, weight: 0.08,
  length: 0.88, bounce: 0.14, bounceSoftness: 0.75, smoothness: 0.6, room: 0.26,
};

let S: SoundSettings = loadSettings();

function loadSettings(): SoundSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(pkey("go.sound")) || "null");
    if (saved && typeof saved === "object") {
      const out = { ...DEFAULT_SOUND };
      for (const k of Object.keys(out) as (keyof SoundSettings)[]) if (typeof saved[k] === "number" && isFinite(saved[k])) out[k] = saved[k];
      return out;
    }
  } catch { /* ignore */ }
  return { ...DEFAULT_SOUND };
}

export function getSoundSettings(): SoundSettings { return { ...S }; }

/** Change settings (saved in this browser) and update anything already playing. */
export function setSoundSettings(next: Partial<SoundSettings>) {
  const lengthChanged = next.length !== undefined && next.length !== S.length;
  S = { ...S, ...next };
  try { localStorage.setItem(pkey("go.sound"), JSON.stringify(S)); } catch { /* ignore */ }
  if (live) {
    live.out.gain.value = S.volume;
    live.wet.gain.value = S.room;
    if (lengthChanged && ctx) live.conv.buffer = makeRoom(ctx);
  }
}

export function resetSoundSettings() {
  try { localStorage.removeItem(pkey("go.sound")); } catch { /* ignore */ }
  setSoundSettings({ ...DEFAULT_SOUND });
}

// Fixed details of the design (not exposed as settings).
/** How much to boost the bright "click" band, in dB. Lower = less piercing. */
const CLICK_EMPHASIS_DB = 3;
/** Seconds to reach full volume. Longer = softer, less jarring start. */
const ATTACK = 0.004;
/** Gap before the first bounce, in seconds (before length scaling). */
const BOUNCE_GAP_BASE = 0.034;
/** Most taps heard as the stone settles. */
const BOUNCE_TAPS = 5;

// Derived values.
const RING = () => 1.4 * S.length;
const BODY_RING = () => 0.8 * S.length;
const BOUNCE_GAP = () => BOUNCE_GAP_BASE * S.length;
const BOUNCE_RING = () => 1 + 1.17 * S.smoothness;
const SETTLE = () => 0.058 * S.smoothness;

let live: { out: GainNode; wet: GainNode; conv: ConvolverNode } | null = null;

let ctx: AudioContext | null = null;
let noise: AudioBuffer | null = null;
let reverb: ConvolverNode | null = null;
let master: GainNode | null = null;
let sample: AudioBuffer | null = null;
let muted = false;

try { muted = localStorage.getItem(pkey("go.muted")) === "1"; } catch { /* ignore */ }

export function isMuted() { return muted; }
export function setMuted(m: boolean) {
  muted = m;
  try { localStorage.setItem(pkey("go.muted"), m ? "1" : "0"); } catch { /* ignore */ }
}

/** Small warm room: smoothly decaying noise as the reverb's impulse response. */
function makeRoom(a: BaseAudioContext): AudioBuffer {
  const len = Math.max(1, Math.floor(a.sampleRate * 0.6 * S.length));
  const ir = a.createBuffer(2, len, a.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const data = ir.getChannelData(ch);
    for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3.2);
  }
  return ir;
}

/** Build the audio graph. Exported so the sound can be rendered offline for testing. */
export function buildGraph(a: BaseAudioContext) {
  const n = a.createBuffer(1, Math.floor(a.sampleRate * 0.1), a.sampleRate);
  const d = n.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;

  const conv = a.createConvolver();
  conv.buffer = makeRoom(a);

  // Gentle top-end roll-off keeps the click from sounding harsh or digital.
  const out = a.createGain();
  out.gain.value = S.volume;
  const tone = a.createBiquadFilter();
  tone.type = "lowpass";
  tone.frequency.value = 4600;
  out.connect(tone).connect(a.destination);
  const wet = a.createGain();
  wet.gain.value = S.room;
  // Darken the echo so the room sounds like wood, not tile.
  const warm = a.createBiquadFilter();
  warm.type = "lowpass";
  warm.frequency.value = 2800;
  conv.connect(warm).connect(wet).connect(out);
  return { noise: n, reverb: conv, master: out, wet };
}

function audio(): AudioContext | null {
  if (ctx) return ctx;
  const AC = window.AudioContext || (window as any).webkitAudioContext;
  if (!AC) return null;
  ctx = new AC();
  const g = buildGraph(ctx);
  ({ noise, reverb, master } = g);
  live = { out: g.master, wet: g.wet, conv: g.reverb };
  return ctx;
}

/** Load a real recording if the server has one. */
export async function loadStoneSample(url: string | null) {
  if (!url) return;
  const a = audio();
  if (!a) return;
  try {
    const res = await fetch(url);
    if (!res.ok) return;
    sample = await a.decodeAudioData(await res.arrayBuffer());
  } catch { sample = null; }
}

/** Browsers only allow sound after the user has interacted with the page. */
export function unlockAudio() {
  const a = audio();
  if (a && a.state === "suspended") void a.resume();
}

/**
 * One stone strike. `pitch` scales every frequency (1 = a stone hitting the board);
 * `body` is how much board resonance to include (0 for stones knocking each other).
 */
export function strike(
  a: BaseAudioContext, g: { noise: AudioBuffer; reverb: AudioNode; master: AudioNode },
  at: number, gain: number, pitch: number, body = 1, round = 0, ring = 1,
) {
  const send = (node: AudioNode) => { node.connect(g.master); node.connect(g.reverb); };
  pitch *= S.pitch;
  // "Round" hits start more gently and have less of the sharp contact click.
  const attack = ATTACK * (1 + 3 * round);
  const clickLevel = 1 - 0.75 * round;
  const clickTone = 1 - 0.35 * round;
  const jitter = () => 0.99 + Math.random() * 0.02; // ±1%: enough variety, small enough to keep the bounce glide smooth

  // 1. Contact click: ~12 ms of noise, band-limited around 4-5 kHz.
  const src = a.createBufferSource();
  src.buffer = g.noise;
  const hp = a.createBiquadFilter();
  hp.type = "highpass";
  hp.frequency.value = 1300 * pitch * clickTone;
  const bp = a.createBiquadFilter();
  bp.type = "peaking";
  bp.frequency.value = 4600 * pitch * clickTone * jitter();
  bp.Q.value = 1.1;
  bp.gain.value = CLICK_EMPHASIS_DB;
  const cg = a.createGain();
  cg.gain.setValueAtTime(0.0001, at);
  cg.gain.exponentialRampToValueAtTime(0.45 * gain * clickLevel, at + attack * 0.75);
  cg.gain.exponentialRampToValueAtTime(0.0001, at + 0.022 * RING() * ring);
  src.connect(hp).connect(bp).connect(cg);
  send(cg);
  src.start(at);
  src.stop(at + 0.05 * RING() * ring);

  // 2. Board "tock". Mostly band-passed noise (wood texture, not a musical
  //    note), with quieter, short tonal partials. Long pure tones made it
  //    sound hollow, like knocking on an empty box.
  if (body > 0) {
    const f0 = 1250 * pitch * jitter();

    const tex = a.createBufferSource();
    tex.buffer = g.noise;
    const tbp = a.createBiquadFilter();
    tbp.type = "bandpass";
    tbp.frequency.value = f0 * 1.1;
    tbp.Q.value = 2.2;
    const tg = a.createGain();
    tg.gain.setValueAtTime(0.0001, at);
    tg.gain.exponentialRampToValueAtTime(0.55 * gain * body, at + attack);
    tg.gain.exponentialRampToValueAtTime(0.0001, at + 0.04 * BODY_RING() * ring);
    tex.connect(tbp).connect(tg);
    send(tg);
    tex.start(at);
    tex.stop(at + 0.06 * ring);

    const partials: [number, number, number][] = [
      // [frequency ratio, level, decay seconds]
      [1, 0.2, 0.06],
      [1.58, 0.1, 0.04],
      [2.37, 0.05, 0.025],
    ];
    for (const [ratio, level, decay] of partials) {
      const osc = a.createOscillator();
      osc.type = "sine";
      osc.frequency.value = f0 * ratio;
      const og = a.createGain();
      og.gain.setValueAtTime(0.0001, at);
      og.gain.exponentialRampToValueAtTime(level * gain * body, at + attack);
      og.gain.exponentialRampToValueAtTime(0.0001, at + decay * BODY_RING() * ring);
      osc.connect(og);
      send(og);
      osc.start(at);
      osc.stop(at + decay * BODY_RING() * ring + 0.01);
    }

    // 3. Solid weight: a very short low knock from a thick board. Kept brief
    //    (~20 ms) so it adds density without turning into a thud.
    if (S.weight > 0) {
      const low = a.createOscillator();
      low.type = "sine";
      low.frequency.setValueAtTime(430 * pitch, at);
      low.frequency.exponentialRampToValueAtTime(330 * pitch, at + 0.02 * S.length);
      const lg = a.createGain();
      lg.gain.setValueAtTime(0.0001, at);
      lg.gain.exponentialRampToValueAtTime(S.weight * gain * body, at + attack);
      lg.gain.exponentialRampToValueAtTime(0.0001, at + 0.022 * S.length);
      low.connect(lg).connect(g.master); // dry only: echo on lows sounds boomy
      low.start(at);
      low.stop(at + 0.03);
    }
  }
}

/**
 * A stone being set down: the main hit, then a quick settling bounce. Each
 * bounce is softer and comes sooner than the last (like a dropped coin
 * settling), using the same tone as the main hit. Returns when the sound ends.
 */
export function stone(
  a: BaseAudioContext, g: { noise: AudioBuffer; reverb: AudioNode; master: AudioNode },
  at: number, gain = 1,
): number {
  strike(a, g, at, gain, S.mainPitch, S.body, S.softness);
  // Work out the bounces first so their pitch can glide evenly from just
  // below the main hit down to the base pitch on the last tap.
  const taps: number[] = [];
  for (let level = S.bounce; taps.length < BOUNCE_TAPS && level > 0.02; level *= 0.55) taps.push(level);
  let t = at;
  let gap = BOUNCE_GAP() * (0.9 + Math.random() * 0.2);
  taps.forEach((level, i) => {
    t += gap;
    const step = (i + 1) / taps.length; // 1/n ... 1
    const pitch = S.mainPitch + (1 - S.mainPitch) * step;
    // Small bounces carry less board resonance, so they sound lighter.
    strike(a, g, t, gain * level * (0.85 + Math.random() * 0.3), pitch, 0.8, S.bounceSoftness, BOUNCE_RING());
    gap *= 0.62 + Math.random() * 0.08;
  });

  // Soft settling layer: one smooth, quiet wash of wood texture under the
  // bounces, so they flow together instead of sounding like separate ticks.
  if (SETTLE() > 0 && taps.length) {
    const end = t + 0.07 * S.length;
    const src = a.createBufferSource();
    src.buffer = g.noise;
    src.loop = true;
    const bp = a.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.value = 1250 * S.pitch * 1.05;
    bp.Q.value = 1.4;
    const lp = a.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 2600;
    const sg = a.createGain();
    const start = at + 0.004;
    sg.gain.setValueAtTime(0.0001, start);
    sg.gain.exponentialRampToValueAtTime(SETTLE() * gain, at + BOUNCE_GAP() * 0.8);
    sg.gain.exponentialRampToValueAtTime(0.0001, end);
    src.connect(bp).connect(lp).connect(sg);
    sg.connect(g.master);
    sg.connect(g.reverb);
    src.start(start);
    src.stop(end + 0.01);
  }
  return t + 0.08 * S.length;
}

/** Play a stone being placed; captures add the sound of stones being picked up. */
export function playStone(captured = 0) {
  if (muted) return;
  const a = audio();
  if (!a || !noise || !reverb || !master) return;
  if (a.state === "suspended") void a.resume();
  const t = a.currentTime + 0.005;
  if (sample) {
    const src = a.createBufferSource();
    src.buffer = sample;
    src.playbackRate.value = 0.96 + Math.random() * 0.08;
    src.connect(master);
    src.start(t);
  }
  const end = sample ? t + 0.12 : stone(a, { noise, reverb, master }, t);
  // Captured stones clicking against each other as they're picked up: lighter and higher, no board.
  const rattles = Math.min(captured, 4);
  for (let i = 0; i < rattles; i++) {
    strike(a, { noise, reverb, master }, end + 0.04 + i * 0.05 + Math.random() * 0.02, 0.32, 1.35 + Math.random() * 0.25, 0.35);
  }
}
