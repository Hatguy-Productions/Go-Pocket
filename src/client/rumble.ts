import { pkey } from "./profile.js";
// Controller rumble. Uses the controller's own motors when the browser exposes
// them (Gamepad vibrationActuator), otherwise the device's vibration motor.

export type RumbleKind = "stone" | "capture" | "right" | "wrong" | "win" | "lose" | "test";
export type RumbleLevel = 0 | 1 | 2 | 3; // off, light, medium, strong

let level: RumbleLevel = 2;
try {
  const v = localStorage.getItem(pkey("pocket.rumble"));
  if (v !== null) level = Math.max(0, Math.min(3, Number(v))) as RumbleLevel;
} catch { /* ignore */ }

export function getRumble(): RumbleLevel { return level; }
export function setRumble(v: RumbleLevel) {
  level = v;
  try { localStorage.setItem(pkey("pocket.rumble"), String(v)); } catch { /* ignore */ }
}

/** Pulses: [duration ms, strength 0-1, pause after ms]. */
const PATTERNS: Record<RumbleKind, [number, number, number][]> = {
  stone: [[22, 0.35, 0]],
  capture: [[45, 0.7, 0]],
  right: [[40, 0.5, 70], [60, 0.7, 0]],
  wrong: [[120, 0.45, 0]],
  win: [[60, 0.6, 80], [60, 0.6, 80], [140, 0.9, 0]],
  lose: [[220, 0.5, 0]],
  test: [[22, 0.35, 300], [45, 0.7, 0]],
};
const SCALE: Record<RumbleLevel, number> = { 0: 0, 1: 0.55, 2: 0.8, 3: 1 };

type Actuator = { playEffect?: (type: string, params: Record<string, number>) => Promise<unknown> };
function actuator(): Actuator | null {
  try {
    const pads = navigator.getGamepads ? Array.from(navigator.getGamepads()) : [];
    for (const p of pads) {
      const a = (p as unknown as { vibrationActuator?: Actuator } | null)?.vibrationActuator;
      if (a?.playEffect) return a;
    }
  } catch { /* ignore */ }
  return null;
}

/** What this device can do: "controller", "device" or "none". */
export function rumbleSupport(): "controller" | "device" | "none" {
  if (actuator()) return "controller";
  if (typeof navigator.vibrate === "function") return "device";
  return "none";
}

export function rumble(kind: RumbleKind) {
  const s = SCALE[level];
  if (!s) return;
  const pulses = PATTERNS[kind];
  const act = actuator();
  if (act) {
    let t = 0;
    for (const [ms, strength, pause] of pulses) {
      const m = Math.min(1, strength * s);
      void act.playEffect!("dual-rumble", { startDelay: t, duration: ms, strongMagnitude: m * 0.8, weakMagnitude: m }).catch(() => undefined);
      t += ms + pause;
    }
    return;
  }
  if (typeof navigator.vibrate === "function") {
    // A phone-style motor can't change strength, only length: scale the length instead.
    const pattern: number[] = [];
    pulses.forEach(([ms, strength, pause], i) => {
      pattern.push(Math.max(8, Math.round(ms * (0.4 + 0.6 * strength) * s)));
      if (i < pulses.length - 1) pattern.push(pause);
    });
    try { navigator.vibrate(pattern); } catch { /* ignore */ }
  }
}
