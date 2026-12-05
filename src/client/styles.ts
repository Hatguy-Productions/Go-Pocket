import { pkey } from "./profile.js";
// Board and stone styles. The choice is saved per browser.

export interface StyleChoice {
  board: string;
  stones: string;
  /** Finish of the Slate & shell stones. */
  slate?: SlateFinish;
  shell?: ShellFinish;
}
export type SlateFinish = "matte" | "satin" | "polished";
export type ShellFinish = "polished" | "satin" | "gloss";
export const SLATE_FINISHES: { id: SlateFinish; label: string }[] = [
  { id: "matte", label: "Matte" }, { id: "satin", label: "Satin" }, { id: "polished", label: "Polished" },
];
export const SHELL_FINISHES: { id: ShellFinish; label: string }[] = [
  { id: "polished", label: "Polished" }, { id: "satin", label: "Satin" }, { id: "gloss", label: "High gloss" },
];

export const BOARD_STYLES = [
  { id: "kaya", label: "Kaya", swatch: "#dcb35c" },
  { id: "pale", label: "Light wood", swatch: "#eed7a1" },
  { id: "walnut", label: "Dark wood", swatch: "#a9773f" },
  { id: "plain", label: "Plain", swatch: "#e4ddcd" },
  { id: "night", label: "Night", swatch: "#2b2f36" },
] as const;

export const STONE_STYLES = [
  { id: "shell", label: "Slate & shell" },
  { id: "glass", label: "Glass (yunzi)" },
  { id: "flat", label: "Flat" },
] as const;

const DEFAULT_STYLE: StyleChoice = { board: "kaya", stones: "shell" };
let current: StyleChoice = load();

function load(): StyleChoice {
  try {
    const s = JSON.parse(localStorage.getItem(pkey("go.style")) || "null");
    if (s && BOARD_STYLES.some((b) => b.id === s.board) && STONE_STYLES.some((t) => t.id === s.stones)) return s;
  } catch { /* ignore */ }
  return { ...DEFAULT_STYLE };
}

export function getStyle(): StyleChoice { return { ...current }; }

export function setStyle(next: Partial<StyleChoice>) {
  current = { ...current, ...next };
  try { localStorage.setItem(pkey("go.style"), JSON.stringify(current)); } catch { /* ignore */ }
  applyStyle();
}

/** Board colours come from CSS (keyed off these attributes); wood grain is generated. */
export function applyStyle() {
  document.body.dataset.board = current.board;
  document.body.dataset.stones = current.stones;
  void applyWood(current.board);
}

// ---------- Wood grain ----------
// Real Go boards are usually cut so the grain runs in straight, fine lines
// (masame). Each wood gets a texture drawn once on the device: growth lines of
// uneven spacing and strength, a gentle wave, colour variation and fine fibres.
type RGB = [number, number, number];
interface WoodSpec {
  base: RGB; dark: RGB; light: RGB;
  /** Average distance between growth lines, in texture pixels (1024 wide). */
  spacing: number;
  /** How wide and how dark the lines are. */
  lineWidth: number; strength: number;
  /** How much the grain wanders sideways, in pixels. */
  wave: number;
  /** Large soft patches of lighter/darker wood, and fine fibre noise. */
  mottle: number; fibre: number;
  seed: number;
}
const WOODS: Record<string, WoodSpec> = {
  kaya:   { base: [222, 182, 98],  dark: [184, 134, 62], light: [238, 206, 136], spacing: 12, lineWidth: 1.3, strength: 0.45, wave: 9,  mottle: 0.09, fibre: 0.03,  seed: 7 },
  pale:   { base: [238, 216, 164], dark: [210, 176, 116], light: [248, 232, 194], spacing: 14, lineWidth: 1.2, strength: 0.32, wave: 7,  mottle: 0.06, fibre: 0.022, seed: 3 },
  walnut: { base: [166, 114, 60],  dark: [118, 74, 36],  light: [192, 142, 84],  spacing: 17, lineWidth: 2.2, strength: 0.42, wave: 16, mottle: 0.12, fibre: 0.035, seed: 19 },
};

/** Overall strength of the grain, lines, colour patches and fibres (1 = as tuned). */
const GRAIN_CONTRAST = 1.05;

function mulberry(seed: number) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/** Smooth 2-D value noise on a small grid (0..1). */
function valueNoise(rnd: () => number, cells: number) {
  const g = Array.from({ length: (cells + 1) * (cells + 1) }, rnd);
  const at = (i: number, j: number) => g[(j % (cells + 1)) * (cells + 1) + (i % (cells + 1))];
  const sm = (t: number) => t * t * (3 - 2 * t);
  return (x: number, y: number) => { // x, y in 0..1
    const fx = x * cells, fy = y * cells;
    const i = Math.floor(fx), j = Math.floor(fy);
    const tx = sm(fx - i), ty = sm(fy - j);
    const a = at(i, j) + (at(i + 1, j) - at(i, j)) * tx;
    const b = at(i, j + 1) + (at(i + 1, j + 1) - at(i, j + 1)) * tx;
    return a + (b - a) * ty;
  };
}

export function woodPixels(spec: WoodSpec, size: number): Uint8ClampedArray<ArrayBuffer> {
  const rnd = mulberry(spec.seed);
  const scale = size / 1024;
  // Growth lines along the grain coordinate u (lines run top to bottom).
  const L = Math.ceil(size * 1.3) + 4;
  const prof = new Float32Array(L);
  for (let pos = rnd() * spec.spacing * scale; pos < L; ) {
    const w = (0.6 + rnd() * spec.lineWidth) * scale;
    const k = spec.strength * (0.35 + 0.65 * rnd());
    // A sharp dark line with a softer shadow on one side (latewood into earlywood).
    for (let i = Math.floor(-3 * w); i <= Math.ceil(6 * w); i++) {
      const p = Math.round(pos + i);
      if (p < 0 || p >= L) continue;
      const v = i < 0 ? Math.exp(-(i * i) / (w * w)) : Math.exp(-(i * i) / (w * w)) + 0.25 * Math.exp(-i / (4 * w));
      prof[p] += k * v;
    }
    // Lines come in loose groups: mostly regular, sometimes a wider gap.
    pos += spec.spacing * scale * (rnd() < 0.15 ? 1.6 + rnd() : 0.55 + rnd() * 0.7);
  }
  const fibreProf = Float32Array.from({ length: L }, () => rnd() - 0.5);
  const warp = valueNoise(rnd, 2), warp2 = valueNoise(rnd, 4), mott = valueNoise(rnd, 4), mott2 = valueNoise(rnd, 9);
  const out = new Uint8ClampedArray(new ArrayBuffer(size * size * 4));
  const { base, dark, light } = spec;
  for (let y = 0; y < size; y++) {
    const fy = y / size;
    for (let x = 0; x < size; x++) {
      const fx = x / size;
      // Grain drifts gently sideways as it runs down the board.
      const u = x + ((warp(fx * 0.5, fy) - 0.5) * 2 * spec.wave + (warp2(fx * 0.7, fy * 0.8) - 0.5) * spec.wave * 0.35) * scale + size * 0.15;
      const i0 = Math.max(0, Math.min(L - 2, Math.floor(u))), t = u - Math.floor(u);
      const line = Math.min(1, (prof[i0] * (1 - t) + prof[i0 + 1] * t) * GRAIN_CONTRAST);
      const fib = (fibreProf[i0] * (1 - t) + fibreProf[i0 + 1] * t) * spec.fibre * GRAIN_CONTRAST;
      const m = ((mott(fx, fy * 0.5) - 0.5) * 2 + (mott2(fx * 2, fy) - 0.5)) * spec.mottle * GRAIN_CONTRAST;
      const o = (y * size + x) * 4;
      for (let c = 0; c < 3; c++) {
        let v = base[c] + (dark[c] - base[c]) * line;
        v += (m > 0 ? light[c] - v : v - dark[c]) * m;
        v *= 1 - fib;
        out[o + c] = v;
      }
      out[o + 3] = 255;
    }
  }
  return out;
}

const woodCache = new Map<string, string>();
const WOOD_CACHE = "go-pocket-wood";
/** Bump when the wood settings change, so old textures are redrawn. */
const WOOD_VERSION = 2;
async function applyWood(board: string) {
  const spec = WOODS[board];
  const style = document.body.style;
  if (!spec) { style.removeProperty("--wood-img"); return; }
  let url = woodCache.get(board);
  if (!url) {
    // Drawn once, then kept on the device so later launches are instant.
    const key = `wood-${board}-${WOOD_VERSION}`;
    let blob: Blob | null = null;
    try {
      const hit = await (await caches.open(WOOD_CACHE)).match(key);
      if (hit) blob = await hit.blob();
    } catch { /* no cache */ }
    if (!blob) {
      const size = 1024;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.putImageData(new ImageData(woodPixels(spec, size), size, size), 0, 0);
      blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.9));
      if (!blob) return;
      try { await (await caches.open(WOOD_CACHE)).put(key, new Response(blob, { headers: { "content-type": "image/jpeg" } })); } catch { /* fine */ }
    }
    url = URL.createObjectURL(blob);
    woodCache.set(board, url);
  }
  if (current.board === board) style.setProperty("--wood-img", `url(${url})`);
}

const SVG_NS = "http://www.w3.org/2000/svg";
function el(tag: string, attrs: Record<string, string | number>, parent?: Element) {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  parent?.appendChild(e);
  return e;
}

interface StoneLook {
  black: [string, string][]; // gradient stops [offset, colour]
  white: [string, string][];
  blackEdge: string;
  whiteEdge: string;
  edgeWidth: number;
  shadow: boolean;
  shellLines: boolean;
}

const LOOKS: Record<string, StoneLook> = {
  shell: {
    // Slate: matte charcoal with a soft, broad sheen (drawn by drawShellSlate).
    black: [["0%", "#4d4d51"], ["30%", "#2f2f32"], ["72%", "#1f1f21"], ["100%", "#151516"]],
    // Clamshell: warm white, a little translucent towards the rim.
    white: [["0%", "#fdfaf3"], ["30%", "#f0e9dc"], ["74%", "#d8cdb8"], ["100%", "#bfb29a"]],
    blackEdge: "#050505", whiteEdge: "#a79f8d", edgeWidth: 0.014, shadow: true, shellLines: true,
  },
  glass: {
    // Yunzi: black glows faintly green-blue at the edge; white is creamy and matte.
    black: [["0%", "#61706b"], ["35%", "#1c2321"], ["100%", "#040505"]],
    white: [["0%", "#fffef8"], ["60%", "#f1ebdc"], ["100%", "#d2c9b3"]],
    blackEdge: "#0a0d0c", whiteEdge: "#b3ab97", edgeWidth: 0.02, shadow: true, shellLines: false,
  },
  flat: {
    black: [["0%", "#1b1b1b"], ["100%", "#1b1b1b"]],
    white: [["0%", "#f7f7f5"], ["100%", "#f7f7f5"]],
    blackEdge: "#000", whiteEdge: "#6f6f6f", edgeWidth: 0.035, shadow: false, shellLines: false,
  },
};

const look = () => LOOKS[current.stones] || LOOKS.shell;
const R = 0.47;
/** Different clamshell stripe patterns; each stone picks one and a rotation. */
const SHELL_VARIANTS = 6;

/** A small, fixed pseudo-random sequence (same every time, so stones don't flicker). */
function rand(seed: number) {
  let t = seed * 2654435761 >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/** Add the stone gradients and shared shapes for the current style. */
export function stoneDefs(defs: Element) {
  const L = look();
  const gb = el("radialGradient", { id: "gb", cx: "38%", cy: "32%", r: "70%", fx: "34%", fy: "27%" }, defs);
  for (const [o, c] of L.black) el("stop", { offset: o, "stop-color": c }, gb);
  const gw = el("radialGradient", { id: "gw", cx: "38%", cy: "33%", r: "72%", fx: "33%", fy: "27%" }, defs);
  for (const [o, c] of L.white) el("stop", { offset: o, "stop-color": c }, gw);
  // Soft shadow under every stone.
  const gs = el("radialGradient", { id: "gshadow" }, defs);
  el("stop", { offset: "55%", "stop-color": "#000", "stop-opacity": 0.32 }, gs);
  el("stop", { offset: "100%", "stop-color": "#000", "stop-opacity": 0 }, gs);
  if (!L.shellLines) return;

  // Everything below is drawn as circles on the stone's own centre, with the
  // direction of the light coming from where each gradient is centred, so no
  // effect can stick out past the stone or make it look shifted.
  const grad = (id: string, stops: [string, string, number][], o: Record<string, string> = {}) => {
    const g = el("radialGradient", { id, ...o }, defs);
    for (const [off, color, op] of stops) el("stop", { offset: off, "stop-color": color, "stop-opacity": op }, g);
  };
  // Slate body for each finish (matte uses the style's own "gb").
  const slateBody: Record<SlateFinish, [string, string][]> = {
    matte: L.black,
    satin: [["0%", "#5d5d62"], ["26%", "#343438"], ["68%", "#1a1a1c"], ["100%", "#0d0d0e"]],
    polished: [["0%", "#45454a"], ["22%", "#1f1f22"], ["66%", "#0c0c0d"], ["100%", "#040404"]],
  };
  for (const f of Object.keys(slateBody) as SlateFinish[]) {
    const g = el("radialGradient", { id: `gb-${f}`, cx: "38%", cy: "32%", r: "70%", fx: "34%", fy: "27%" }, defs);
    for (const [o, c] of slateBody[f]) el("stop", { offset: o, "stop-color": c }, g);
  }
  // Light from the board bouncing onto the lower-right edge.
  const bounce = { cx: "40%", cy: "37%", r: "64%" };
  grad("gb-bounce", [["80%", "#e8dcc4", 0], ["100%", "#e8dcc4", 0.17]], bounce);
  grad("gw-bounce", [["78%", "#fff", 0], ["100%", "#fff", 0.4]], bounce);
  // A wide, dim sheen (matte/satin) and a crisp highlight (polished/gloss).
  grad("g-sheen", [["0%", "#fff", 1], ["100%", "#fff", 0]]);
  grad("g-spot", [["0%", "#fff", 1], ["35%", "#fff", 0.9], ["60%", "#fff", 0.25], ["100%", "#fff", 0]]);
  // Clamshell: slightly shaded rim.
  grad("gw-rim", [["70%", "#8a7f68", 0], ["100%", "#8a7f68", 0.18]], { cx: "50%", cy: "50%", r: "50%" });

  // Clamshell growth stripes: many fine, nearly parallel bands of slightly uneven
  // spacing and strength, all bowing the same way, like a real hamaguri stone.
  for (let v = 0; v < SHELL_VARIANTS; v++) {
    const sym = el("symbol", { id: `shell${v}`, viewBox: `${-R} ${-R} ${2 * R} ${2 * R}`, overflow: "visible" }, defs);
    const r = rand(v + 11);
    let k = -R + 0.02 + r() * 0.03;
    while (k < R - 0.02) {
      const w = Math.sqrt(R * R - k * k) - 0.015;
      // Nearly straight, with a slight bow towards the shell's hinge.
      const bow = 0.022 + 0.012 * (1 - Math.abs(k) / R);
      const strong = r() < 0.15;
      el("path", {
        d: `M ${-w} ${k} Q 0 ${k - bow} ${w} ${k}`,
        fill: "none",
        stroke: strong ? "#b9ac92" : "#cbc0a9",
        "stroke-width": strong ? 0.011 : 0.005 + r() * 0.004,
        "stroke-opacity": strong ? 0.42 : 0.16 + r() * 0.2,
        "stroke-linecap": "round",
      }, sym);
      k += 0.022 + r() * 0.028;
    }
  }
}

export function stoneEdge(black: boolean) {
  const L = look();
  // On the dark "night" board a pure black edge disappears, so lighten it.
  if (black && current.board === "night") return "#6b7280";
  return black ? L.blackEdge : L.whiteEdge;
}

/** Draw one stone, in the current style, into `parent`. `seed` varies shell patterns per point. */
export function drawStone(parent: Element, x: number, y: number, black: boolean, seed = 0) {
  const L = look();
  if (L.shadow) el("circle", { cx: x + 0.05, cy: y + 0.07, r: 0.5, fill: "url(#gshadow)" }, parent);
  el("circle", {
    cx: x, cy: y, r: R, fill: black ? "url(#gb)" : "url(#gw)",
    stroke: stoneEdge(black), "stroke-width": L.edgeWidth,
  }, parent);
  if (!L.shellLines) return;
  const ell = (cx: number, cy: number, rx: number, ry: number, fill: string, opacity: number, rot: number) =>
    el("ellipse", { cx: x + cx, cy: y + cy, rx, ry, fill, opacity, transform: `rotate(${rot} ${x + cx} ${y + cy})` }, parent);
  if (black) {
    const f = current.slate ?? "matte";
    if (f !== "matte") el("circle", { cx: x, cy: y, r: R, fill: `url(#gb-${f})` }, parent);
    if (f === "matte") ell(-0.13, -0.15, 0.24, 0.17, "url(#g-sheen)", 0.11, -32);
    if (f === "satin") { ell(-0.12, -0.14, 0.25, 0.18, "url(#g-sheen)", 0.16, -32); ell(-0.15, -0.18, 0.11, 0.065, "url(#g-sheen)", 0.35, -35); }
    if (f === "polished") { ell(-0.12, -0.14, 0.26, 0.19, "url(#g-sheen)", 0.1, -32); ell(-0.15, -0.19, 0.1, 0.055, "url(#g-spot)", 0.85, -35); }
    el("circle", { cx: x, cy: y, r: R, fill: "url(#gb-bounce)" }, parent);
    return;
  }
  const f = current.shell ?? "gloss";
  const angle = ((seed * 37) % 70) - 35;
  el("use", {
    href: `#shell${Math.abs(seed) % SHELL_VARIANTS}`, x: x - R, y: y - R, width: 2 * R, height: 2 * R,
    transform: `rotate(${angle} ${x} ${y})`, opacity: f === "satin" ? 1 : f === "gloss" ? 0.85 : 0.95,
  }, parent);
  el("circle", { cx: x, cy: y, r: R - 0.005, fill: "url(#gw-rim)" }, parent);
  el("circle", { cx: x, cy: y, r: R, fill: "url(#gw-bounce)", opacity: f === "satin" ? 0.55 : f === "gloss" ? 1 : 0.8 }, parent);
  if (f === "satin") { ell(-0.11, -0.14, 0.3, 0.21, "url(#g-sheen)", 0.5, -32); return; }
  ell(-0.12, -0.15, 0.27, 0.19, "url(#g-sheen)", f === "gloss" ? 0.75 : 0.65, -32);
  ell(-0.15, -0.19, f === "gloss" ? 0.14 : 0.13, f === "gloss" ? 0.08 : 0.075, "url(#g-spot)", 1, -35);
  if (f === "gloss") ell(0.17, 0.2, 0.05, 0.03, "url(#g-spot)", 0.5, -35);
}
