// Controller input through the browser Gamepad API (standard mapping), plus the
// keyboard as a fallback. Directions repeat while held, like a menu in a game.

export type PadButton =
  | "up" | "down" | "left" | "right"
  | "a" | "b" | "x" | "y"
  | "l1" | "r1" | "l2" | "r2"
  | "start" | "select";

// Standard Gamepad mapping indices (https://w3c.github.io/gamepad/#remapping).
const BUTTONS: [number, PadButton][] = [
  [0, "a"], [1, "b"], [2, "x"], [3, "y"],
  [4, "l1"], [5, "r1"], [6, "l2"], [7, "r2"],
  [8, "select"], [9, "start"],
  [12, "up"], [13, "down"], [14, "left"], [15, "right"],
];
const DIRS: PadButton[] = ["up", "down", "left", "right"];
const REPEAT_DELAY = 280;
const REPEAT_EVERY = 85;
const STICK_DEADZONE = 0.5;

let swapAB = false;
try { swapAB = localStorage.getItem("pocket.swapAB") === "1"; } catch { /* ignore */ }
export function getSwapAB() { return swapAB; }
export function setSwapAB(v: boolean) {
  swapAB = v;
  try { localStorage.setItem("pocket.swapAB", v ? "1" : "0"); } catch { /* ignore */ }
}

type Handler = (button: PadButton, repeat: boolean) => void;

// Android may report one controller press twice: through the Gamepad API and as a
// key event (D-pad -> arrow keys, B -> Back). Whichever source reports a button
// first "owns" it for a moment, and the other source's copy is dropped.
const OWN_MS = 250;
const lastBy = { pad: new Map<PadButton, number>(), key: new Map<PadButton, number>() };
let lastPadB = 0;
/** True if B was just pressed on the controller (so a Back event is a duplicate). */
export function padBackJustPressed() { return performance.now() - lastPadB < 400; }

export function startInput(onButton: Handler, onPadChange: (name: string | null) => void) {
  const held = new Map<PadButton, { since: number; last: number }>();
  let padName: string | null = null;

  const fire = (b: PadButton, repeat: boolean, source: "pad" | "key") => {
    const now = performance.now();
    const other = lastBy[source === "pad" ? "key" : "pad"].get(b);
    if (other !== undefined && now - other < OWN_MS) return;
    lastBy[source].set(b, now);
    if (source === "pad" && b === "b") lastPadB = now;
    onButton(b, repeat);
  };
  const press = (b: PadButton, repeat: boolean) => {
    if (swapAB && (b === "a" || b === "b")) b = b === "a" ? "b" : "a";
    fire(b, repeat, "pad");
  };

  const poll = (now: number) => {
    const pads = navigator.getGamepads ? Array.from(navigator.getGamepads()).filter(Boolean) as Gamepad[] : [];
    const pad = pads[0] || null;
    const name = pad ? pad.id : null;
    if (name !== padName) { padName = name; onPadChange(name); }
    const down = new Set<PadButton>();
    if (pad) {
      for (const [i, b] of BUTTONS) if (pad.buttons[i]?.pressed) down.add(b);
      const [ax = 0, ay = 0] = pad.axes;
      if (ax < -STICK_DEADZONE) down.add("left");
      if (ax > STICK_DEADZONE) down.add("right");
      if (ay < -STICK_DEADZONE) down.add("up");
      if (ay > STICK_DEADZONE) down.add("down");
    }
    for (const b of down) {
      const h = held.get(b);
      if (!h) { held.set(b, { since: now, last: now }); press(b, false); }
      else if (DIRS.includes(b) && now - h.since > REPEAT_DELAY && now - h.last > REPEAT_EVERY) {
        h.last = now;
        press(b, true);
      }
    }
    for (const b of [...held.keys()]) if (!down.has(b)) held.delete(b);
    requestAnimationFrame(poll);
  };
  requestAnimationFrame(poll);

  // Keyboard: arrows/WASD, Enter/Space = A, Backspace/Escape = B, P = X, Y, M/Tab = Start.
  const KEYS: Record<string, PadButton> = {
    ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
    w: "up", s: "down", a: "left", d: "right",
    Enter: "a", " ": "a", Backspace: "b", Escape: "b", p: "x", y: "y", m: "start", Tab: "start",
    q: "l1", e: "r1",
  };
  window.addEventListener("keydown", (e) => {
    const tag = (e.target as HTMLElement)?.tagName;
    if (tag === "INPUT" && (e.target as HTMLInputElement).type === "text") return;
    const b = KEYS[e.key];
    if (!b) return;
    e.preventDefault();
    fire(b, e.repeat, "key");
  });
}
