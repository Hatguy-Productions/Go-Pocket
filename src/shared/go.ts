// Core Go rules engine. Shared by the browser and the server, so it must not
// import anything from Node or the DOM.

export const EMPTY = 0;
export const BLACK = 1;
export const WHITE = 2;
export type Color = typeof BLACK | typeof WHITE;
export type Cell = typeof EMPTY | Color;

export type Rules = "chinese" | "japanese";
export const BOARD_SIZES = [9, 13, 19] as const;
export type BoardSize = (typeof BOARD_SIZES)[number];

export interface GameSettings {
  size: BoardSize;
  komi: number;
  rules: Rules;
  /** Number of fixed handicap stones for Black (0 or 2-9). */
  handicap: number;
}

export type Move =
  | { color: Color; type: "play"; x: number; y: number }
  | { color: Color; type: "pass" };

export type GameResult =
  | { winner: Color; reason: "resign" }
  | { winner: Color | null; reason: "score"; score: ScoreResult };

export interface ScoreResult {
  rules: Rules;
  black: number;
  white: number;
  /** Positive = Black wins by this much, negative = White wins. */
  margin: number;
  winner: Color | null;
  /** Owner of each point after scoring (EMPTY = neutral / dame). */
  ownership: Cell[];
  detail: {
    blackStones: number; whiteStones: number;
    blackTerritory: number; whiteTerritory: number;
    blackPrisoners: number; whitePrisoners: number;
    komi: number; handicapBonus: number;
  };
}

export const other = (c: Color): Color => (c === BLACK ? WHITE : BLACK);
export const colorName = (c: Color) => (c === BLACK ? "Black" : "White");

export function defaultKomi(rules: Rules, handicap: number): number {
  if (handicap > 0) return 0.5;
  return rules === "chinese" ? 7.5 : 6.5;
}

export function normalizeSettings(s: Partial<GameSettings>): GameSettings {
  const size = (BOARD_SIZES as readonly number[]).includes(Number(s.size)) ? (Number(s.size) as BoardSize) : 19;
  const rules: Rules = s.rules === "japanese" ? "japanese" : "chinese";
  let handicap = Math.floor(Number(s.handicap) || 0);
  if (handicap < 2) handicap = 0;
  if (handicap > 9) handicap = 9;
  let komi = Number(s.komi);
  if (!Number.isFinite(komi) || Math.abs(komi) > 150) komi = defaultKomi(rules, handicap);
  komi = Math.round(komi * 2) / 2;
  return { size, rules, handicap, komi };
}

/** Standard fixed handicap points, as [x, y] with y = 0 at the top. */
export function handicapPoints(size: number, n: number): [number, number][] {
  if (n < 2) return [];
  const e = size >= 13 ? 3 : 2;
  const lo = e, hi = size - 1 - e, mid = (size - 1) / 2;
  // Order follows common convention: corners first, then sides, then centre.
  const corners: [number, number][] = [[hi, lo], [lo, hi], [hi, hi], [lo, lo]];
  const sides: [number, number][] = [[lo, mid], [hi, mid], [mid, lo], [mid, hi]];
  const centre: [number, number] = [mid, mid];
  if (n <= 4) return corners.slice(0, n);
  const pts = [...corners];
  if (n >= 6) pts.push(...sides.slice(0, n >= 8 ? 4 : 2));
  if (n % 2 === 1) pts.push(centre);
  return pts;
}

export class Game {
  readonly settings: GameSettings;
  readonly size: number;
  board: Cell[];
  toMove: Color;
  moves: Move[] = [];
  /** Stones each colour has captured (prisoners held). */
  captures: Record<Color, number> = { [BLACK]: 0, [WHITE]: 0 } as Record<Color, number>;
  consecutivePasses = 0;
  /** Point that is illegal to play next due to simple ko, or -1. */
  koPoint = -1;
  private positionHistory: Set<string> = new Set();
  private setupStones: number[] = [];

  constructor(settings: Partial<GameSettings> = {}, moves: Move[] = []) {
    this.settings = normalizeSettings(settings);
    this.size = this.settings.size;
    this.board = new Array(this.size * this.size).fill(EMPTY);
    for (const [x, y] of handicapPoints(this.size, this.settings.handicap)) {
      const p = this.idx(x, y);
      this.board[p] = BLACK;
      this.setupStones.push(p);
    }
    this.toMove = this.settings.handicap > 0 ? WHITE : BLACK;
    this.positionHistory.add(this.key());
    for (const m of moves) {
      const r = m.type === "pass" ? this.pass(m.color) : this.play(m.x, m.y, m.color);
      if (!r.ok) throw new Error(`Invalid move list at move ${this.moves.length + 1}: ${r.error}`);
    }
  }

  get handicapStones(): number[] { return [...this.setupStones]; }

  /** A position with stones already on the board (for lessons and problems). */
  static fromStones(settings: Partial<GameSettings>, black: [number, number][], white: [number, number][], toMove: Color = BLACK): Game {
    const g = new Game({ ...settings, handicap: 0 });
    for (const [x, y] of black) g.board[g.idx(x, y)] = BLACK;
    for (const [x, y] of white) g.board[g.idx(x, y)] = WHITE;
    g.toMove = toMove;
    g.positionHistory = new Set([g.key()]);
    return g;
  }

  idx(x: number, y: number) { return y * this.size + x; }
  xy(p: number): [number, number] { return [p % this.size, Math.floor(p / this.size)]; }
  onBoard(x: number, y: number) { return x >= 0 && y >= 0 && x < this.size && y < this.size; }
  at(x: number, y: number): Cell { return this.board[this.idx(x, y)]; }

  neighbors(p: number): number[] {
    const n = this.size, x = p % n, out: number[] = [];
    if (x > 0) out.push(p - 1);
    if (x < n - 1) out.push(p + 1);
    if (p >= n) out.push(p - n);
    if (p < n * (n - 1)) out.push(p + n);
    return out;
  }

  /** Group containing p and its liberties, on the given board. */
  group(p: number, board: Cell[] = this.board): { stones: number[]; liberties: Set<number> } {
    const color = board[p];
    const stones: number[] = [];
    const liberties = new Set<number>();
    if (color === EMPTY) return { stones, liberties };
    const seen = new Set([p]);
    const stack = [p];
    while (stack.length) {
      const q = stack.pop()!;
      stones.push(q);
      for (const r of this.neighbors(q)) {
        if (board[r] === EMPTY) liberties.add(r);
        else if (board[r] === color && !seen.has(r)) { seen.add(r); stack.push(r); }
      }
    }
    return { stones, liberties };
  }

  private key(board: Cell[] = this.board) { return board.join(""); }

  /** Simulate a move without changing state. */
  tryPlay(x: number, y: number, color: Color = this.toMove):
    { ok: true; board: Cell[]; captured: number[] } | { ok: false; error: string } {
    if (!this.onBoard(x, y)) return { ok: false, error: "Off the board" };
    const p = this.idx(x, y);
    if (this.board[p] !== EMPTY) return { ok: false, error: "Point is occupied" };
    if (p === this.koPoint && color === this.toMove) return { ok: false, error: "Ko: you can't retake immediately" };
    const board = this.board.slice();
    board[p] = color;
    const captured: number[] = [];
    for (const n of this.neighbors(p)) {
      if (board[n] === other(color)) {
        const g = this.group(n, board);
        if (g.liberties.size === 0) for (const s of g.stones) { board[s] = EMPTY; captured.push(s); }
      }
    }
    if (this.group(p, board).liberties.size === 0) return { ok: false, error: "Suicide is not allowed" };
    // Chinese rules use positional superko; Japanese use simple ko (handled above).
    if (this.settings.rules === "chinese" && this.positionHistory.has(this.key(board)))
      return { ok: false, error: "Superko: that would repeat an earlier position" };
    return { ok: true, board, captured };
  }

  isLegal(x: number, y: number, color: Color = this.toMove) { return this.tryPlay(x, y, color).ok; }

  play(x: number, y: number, color: Color = this.toMove): { ok: true; captured: number[] } | { ok: false; error: string } {
    if (color !== this.toMove) return { ok: false, error: `It's ${colorName(this.toMove)}'s turn` };
    const r = this.tryPlay(x, y, color);
    if (!r.ok) return r;
    this.board = r.board;
    this.captures[color] += r.captured.length;
    // Simple ko: a single stone captured a single stone and now has one liberty.
    const p = this.idx(x, y);
    const g = this.group(p);
    this.koPoint = r.captured.length === 1 && g.stones.length === 1 && g.liberties.size === 1 ? r.captured[0] : -1;
    this.positionHistory.add(this.key());
    this.moves.push({ color, type: "play", x, y });
    this.toMove = other(color);
    this.consecutivePasses = 0;
    return { ok: true, captured: r.captured };
  }

  pass(color: Color = this.toMove): { ok: true } | { ok: false; error: string } {
    if (color !== this.toMove) return { ok: false, error: `It's ${colorName(this.toMove)}'s turn` };
    this.moves.push({ color, type: "pass" });
    this.toMove = other(color);
    this.koPoint = -1;
    this.consecutivePasses++;
    return { ok: true };
  }

  /** True once both players have passed in a row. */
  get bothPassed() { return this.consecutivePasses >= 2; }

  /** Returns a fresh game with the last n moves removed. */
  undone(n = 1): Game {
    return new Game(this.settings, this.moves.slice(0, Math.max(0, this.moves.length - n)));
  }

  /** Toggle a whole group dead/alive in a set of dead points. */
  toggleDead(dead: Set<number>, x: number, y: number): Set<number> {
    const p = this.idx(x, y);
    if (this.board[p] === EMPTY) return dead;
    const { stones } = this.group(p);
    const next = new Set(dead);
    const makeDead = !dead.has(p);
    for (const s of stones) makeDead ? next.add(s) : next.delete(s);
    return next;
  }

  score(dead: Set<number> = new Set()): ScoreResult {
    const { rules, komi, handicap } = this.settings;
    const board = this.board.slice();
    const deadBy: Record<Color, number> = { [BLACK]: 0, [WHITE]: 0 } as Record<Color, number>;
    for (const p of dead) if (board[p] !== EMPTY) { deadBy[board[p] as Color]++; board[p] = EMPTY; }

    const ownership: Cell[] = new Array(board.length).fill(EMPTY);
    const terr: Record<Color, number> = { [BLACK]: 0, [WHITE]: 0 } as Record<Color, number>;
    const stones: Record<Color, number> = { [BLACK]: 0, [WHITE]: 0 } as Record<Color, number>;
    const seen = new Uint8Array(board.length);
    for (let p = 0; p < board.length; p++) {
      if (board[p] !== EMPTY) { stones[board[p] as Color]++; ownership[p] = board[p]; continue; }
      if (seen[p]) continue;
      // Flood-fill an empty region and see which colours border it.
      const region: number[] = [];
      const borders = new Set<Cell>();
      const stack = [p];
      seen[p] = 1;
      while (stack.length) {
        const q = stack.pop()!;
        region.push(q);
        for (const r of this.neighbors(q)) {
          if (board[r] === EMPTY) { if (!seen[r]) { seen[r] = 1; stack.push(r); } }
          else borders.add(board[r]);
        }
      }
      if (borders.size === 1) {
        const owner = [...borders][0] as Color;
        terr[owner] += region.length;
        for (const q of region) ownership[q] = owner;
      }
    }

    // Chinese rules: White gets 1 point per handicap stone (matches KataGo's "N" bonus).
    const handicapBonus = rules === "chinese" && handicap > 0 ? handicap : 0;
    let black: number, white: number;
    const blackPrisoners = this.captures[BLACK] + deadBy[WHITE];
    const whitePrisoners = this.captures[WHITE] + deadBy[BLACK];
    if (rules === "chinese") {
      black = stones[BLACK] + terr[BLACK];
      white = stones[WHITE] + terr[WHITE] + komi + handicapBonus;
    } else {
      black = terr[BLACK] + blackPrisoners;
      white = terr[WHITE] + whitePrisoners + komi;
    }
    const margin = black - white;
    return {
      rules, black, white, margin,
      winner: margin > 0 ? BLACK : margin < 0 ? WHITE : null,
      ownership,
      detail: {
        blackStones: stones[BLACK], whiteStones: stones[WHITE],
        blackTerritory: terr[BLACK], whiteTerritory: terr[WHITE],
        blackPrisoners, whitePrisoners, komi, handicapBonus,
      },
    };
  }
}

export function resultString(r: GameResult | null | undefined): string {
  if (!r) return "";
  if (r.reason === "resign") return `${r.winner === BLACK ? "B" : "W"}+R`;
  if (r.winner === null) return "0";
  return `${r.winner === BLACK ? "B" : "W"}+${Math.abs(r.score.margin)}`;
}

/** Human coordinate like "D4" (letters skip I, row 1 at the bottom). */
export function coordName(x: number, y: number, size: number) {
  const letters = "ABCDEFGHJKLMNOPQRSTUVWXYZ";
  return `${letters[x]}${size - y}`;
}

export function parseCoordName(s: string, size: number): [number, number] | null {
  const m = /^([A-HJ-Z])(\d{1,2})$/i.exec(s.trim());
  if (!m) return null;
  const x = "ABCDEFGHJKLMNOPQRSTUVWXYZ".indexOf(m[1].toUpperCase());
  const y = size - Number(m[2]);
  if (x < 0 || x >= size || y < 0 || y >= size) return null;
  return [x, y];
}
