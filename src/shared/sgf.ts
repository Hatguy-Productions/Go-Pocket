// Minimal SGF (FF[4]) reader/writer for the main line of a game.
import {
  BLACK, WHITE, Game, GameSettings, Move, GameResult, normalizeSettings, handicapPoints, resultString, Color,
} from "./go.js";

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/]/g, "\\]");
const sgfCoord = (x: number, y: number) => String.fromCharCode(97 + x) + String.fromCharCode(97 + y);

export interface SgfInfo {
  blackName?: string;
  whiteName?: string;
  result?: GameResult | null;
  /** The RE[] text as written, e.g. "B+3.5", "W+R", "0" (overrides `result` when writing). */
  resultText?: string;
  date?: string;
}

export function toSgf(game: Game, info: SgfInfo = {}): string {
  const s = game.settings;
  const props: string[] = [
    "GM[1]", "FF[4]", "CA[UTF-8]", "AP[Go Pocket:1.0]",
    `SZ[${s.size}]`, `KM[${s.komi}]`, `RU[${s.rules === "japanese" ? "Japanese" : "Chinese"}]`,
  ];
  if (info.date) props.push(`DT[${esc(info.date)}]`);
  if (info.blackName) props.push(`PB[${esc(info.blackName)}]`);
  if (info.whiteName) props.push(`PW[${esc(info.whiteName)}]`);
  if (s.handicap > 0) {
    props.push(`HA[${s.handicap}]`);
    props.push("AB" + handicapPoints(s.size, s.handicap).map(([x, y]) => `[${sgfCoord(x, y)}]`).join(""));
  }
  const res = info.resultText ?? resultString(info.result);
  if (res) props.push(`RE[${res}]`);
  const body = game.moves
    .map((m) => `;${m.color === BLACK ? "B" : "W"}[${m.type === "pass" ? "" : sgfCoord(m.x, m.y)}]`)
    .join("");
  return `(;${props.join("")}\n${body})\n`;
}

type Node = Record<string, string[]>;

/** Parse the main line (first variation at every branch) into nodes. */
interface Tree { nodes: Node[]; children: Tree[] }

function parseNodes(text: string): Node[] {
  let i = text.indexOf("(");
  if (i < 0) throw new Error("Not an SGF file");
  const ws = () => { while (i < text.length && /\s/.test(text[i])) i++; };

  function parseTree(): Tree {
    i++; // skip "("
    const tree: Tree = { nodes: [], children: [] };
    while (i < text.length) {
      ws();
      const ch = text[i];
      if (ch === ";") { i++; tree.nodes.push(parseNode()); }
      else if (ch === "(") tree.children.push(parseTree());
      else if (ch === ")") { i++; return tree; }
      else i++; // tolerate junk
    }
    return tree;
  }

  function parseNode(): Node {
    const node: Node = {};
    while (i < text.length) {
      ws();
      if (!/[A-Za-z]/.test(text[i] || "")) return node;
      let id = "";
      while (i < text.length && /[A-Za-z]/.test(text[i])) id += text[i++];
      id = id.replace(/[a-z]/g, ""); // old-style ids like "AddBlack"
      const values: string[] = [];
      while (true) {
        ws();
        if (text[i] !== "[") break;
        i++;
        let v = "";
        while (i < text.length && text[i] !== "]") {
          if (text[i] === "\\") i++;
          v += text[i++];
        }
        i++;
        values.push(v);
      }
      node[id] = (node[id] || []).concat(values);
    }
    return node;
  }

  // Main line = each tree's nodes followed by its first child, recursively.
  const out: Node[] = [];
  let t: Tree | undefined = parseTree();
  while (t) { out.push(...t.nodes); t = t.children[0]; }
  return out;
}

export interface LoadedSgf {
  settings: GameSettings;
  moves: Move[];
  info: SgfInfo;
  warnings: string[];
}

export function fromSgf(text: string): LoadedSgf {
  const nodes = parseNodes(text);
  if (!nodes.length) throw new Error("SGF file has no game data");
  const root = nodes[0];
  const warnings: string[] = [];
  const size = Number((root.SZ?.[0] || "19").split(":")[0]);
  if (![9, 13, 19].includes(size)) throw new Error(`Board size ${size} isn't supported (only 9, 13, 19)`);
  const ru = (root.RU?.[0] || "").toLowerCase();
  const rules = ru.startsWith("jap") || ru.startsWith("kor") ? "japanese" : "chinese";
  const handicap = Number(root.HA?.[0] || 0);
  const settings = normalizeSettings({
    size: size as 9 | 13 | 19, rules, handicap,
    komi: root.KM ? Number(root.KM[0]) : undefined,
  });

  const toXY = (v: string): [number, number] | null => {
    if (v === "" || (v === "tt" && size <= 19)) return null;
    return [v.charCodeAt(0) - 97, v.charCodeAt(1) - 97];
  };

  // Check that any AB stones match our fixed handicap placement.
  const ab = (root.AB || []).map(toXY).filter(Boolean) as [number, number][];
  if (root.AW?.length) warnings.push("White setup stones (AW) were ignored");
  const expected = new Set(handicapPoints(size, settings.handicap).map(([x, y]) => `${x},${y}`));
  const got = new Set(ab.map(([x, y]) => `${x},${y}`));
  if (ab.length && (got.size !== expected.size || [...got].some((k) => !expected.has(k))))
    warnings.push("Handicap stones were placed at standard points; the file used a different layout");

  const moves: Move[] = [];
  const game = new Game(settings);
  for (const node of nodes) {
    for (const key of ["B", "W"] as const) {
      if (!node[key]) continue;
      const color: Color = key === "B" ? BLACK : WHITE;
      const xy = toXY(node[key][0]);
      // Some files have two moves by the same colour; insert a pass to keep turns valid.
      if (color !== game.toMove) {
        game.pass(game.toMove);
        moves.push({ color: other(color), type: "pass" });
      }
      const r = xy ? game.play(xy[0], xy[1], color) : game.pass(color);
      if (!r.ok) throw new Error(`Illegal move ${moves.length + 1} in SGF: ${r.error}`);
      moves.push(xy ? { color, type: "play", x: xy[0], y: xy[1] } : { color, type: "pass" });
    }
  }

  let result: GameResult | null = null;
  const re = (root.RE?.[0] || "").trim();
  if (/^[BW]\+R/i.test(re)) result = { winner: re[0].toUpperCase() === "B" ? BLACK : WHITE, reason: "resign" };

  return {
    settings, moves, warnings,
    info: { blackName: root.PB?.[0]?.trim() || undefined, whiteName: root.PW?.[0]?.trim() || undefined, date: root.DT?.[0], result, resultText: re || undefined },
  };
}

function other(c: Color): Color { return c === BLACK ? WHITE : BLACK; }

/** Read an SGF result like "B+3.5", "W+R", "B+T", "0"/"Draw". */
export function parseResult(re: string | undefined): { winner: Color | null; margin: number | null; resign: boolean } | null {
  if (!re) return null;
  const t = re.trim();
  if (/^(0|draw|jigo)$/i.test(t)) return { winner: null, margin: null, resign: false };
  const m = /^([BW])\+(.*)$/i.exec(t);
  if (!m) return null;
  const winner = m[1].toUpperCase() === "B" ? BLACK : WHITE;
  const rest = m[2].trim();
  const n = Number(rest);
  return { winner, margin: rest && Number.isFinite(n) ? n : null, resign: /^r/i.test(rest) };
}
