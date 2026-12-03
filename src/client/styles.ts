import { pkey } from "./profile.js";
// Board and stone styles. The choice is saved per browser.

export interface StyleChoice { board: string; stones: string }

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

/** Board colours and grain come from CSS, keyed off these attributes. */
export function applyStyle() {
  document.body.dataset.board = current.board;
  document.body.dataset.stones = current.stones;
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
    black: [["0%", "#6a6a6a"], ["100%", "#050505"]],
    white: [["0%", "#ffffff"], ["100%", "#cdcac2"]],
    blackEdge: "#000", whiteEdge: "#8d8a82", edgeWidth: 0.02, shadow: true, shellLines: true,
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

/** Add the stone gradients (ids "gb" and "gw") for the current style. */
export function stoneDefs(defs: Element) {
  const L = look();
  const gb = el("radialGradient", { id: "gb", cx: "36%", cy: "30%", r: "72%" }, defs);
  for (const [o, c] of L.black) el("stop", { offset: o, "stop-color": c }, gb);
  const gw = el("radialGradient", { id: "gw", cx: "35%", cy: "30%", r: "75%" }, defs);
  for (const [o, c] of L.white) el("stop", { offset: o, "stop-color": c }, gw);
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
  if (L.shadow) el("circle", { cx: x + 0.04, cy: y + 0.06, r: 0.47, fill: "rgba(0,0,0,.25)" }, parent);
  el("circle", {
    cx: x, cy: y, r: 0.47, fill: black ? "url(#gb)" : "url(#gw)",
    stroke: stoneEdge(black), "stroke-width": L.edgeWidth,
  }, parent);
  if (!black && L.shellLines) {
    // Clamshell stones have faint, gently curved growth lines.
    const angle = ((seed * 47) % 50) - 25;
    const g = el("g", { transform: `rotate(${angle} ${x} ${y})`, opacity: 0.32 }, parent);
    for (const k of [-0.26, -0.13, 0, 0.13, 0.26]) {
      const w = Math.sqrt(0.47 * 0.47 - k * k) - 0.05;
      el("path", {
        d: `M ${x - w} ${y + k} Q ${x} ${y + k - 0.07} ${x + w} ${y + k}`,
        fill: "none", stroke: "#b9b3a6", "stroke-width": 0.011,
      }, g);
    }
  }
}
