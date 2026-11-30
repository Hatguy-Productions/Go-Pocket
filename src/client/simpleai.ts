// A small heuristic AI used when KataGo isn't installed. It's weak (roughly
// beginner level) but plays legal, sensible-looking moves and knows when to pass.
import { Game, Color, EMPTY, other } from "../shared/go.js";
import type { AiMove } from "./engine.js";


/** strength 0..1: higher = less random. */
export function simpleMove(game: Game, color: Color, strength = 0.5, rand = Math.random): AiMove {
  const n = game.size;
  const total = n * n;
  const stonesOnBoard = game.board.filter((c) => c !== EMPTY).length;
  let best: { x: number; y: number; score: number } | null = null;

  for (let p = 0; p < total; p++) {
    if (game.board[p] !== EMPTY) continue;
    const [x, y] = game.xy(p);
    const r = game.tryPlay(x, y, color);
    if (!r.ok) continue;
    if (isOwnEye(game, p, color)) continue;

    let score = 0;
    score += r.captured.length * 40;

    // Liberties of the new group after the move.
    const g = game.group(p, r.board);
    const libs = g.liberties.size;
    if (libs === 1 && r.captured.length === 0) score -= 60; // self-atari
    else if (libs === 2) score -= 4;

    // Rescue own groups that were in atari.
    for (const nb of game.neighbors(p)) {
      if (game.board[nb] === color && game.group(nb).liberties.size === 1 && libs >= 2) score += 35 + game.group(nb).stones.length * 5;
    }
    // Put opponent groups in atari / reduce their liberties.
    const seen = new Set<number>();
    for (const nb of game.neighbors(p)) {
      if (r.board[nb] !== other(color) || seen.has(nb)) continue;
      const og = game.group(nb, r.board);
      og.stones.forEach((s) => seen.add(s));
      if (og.liberties.size === 1) score += 12 + og.stones.length * 3;
      else if (og.liberties.size === 2) score += 3;
    }

    // Shape and position.
    const line = Math.min(x, y, n - 1 - x, n - 1 - y); // 0 = edge
    const early = stonesOnBoard < total * 0.15;
    if (early) score += line === 2 || line === 3 ? 10 : line <= 1 ? -12 : 2;
    else if (line === 0) score -= 4;

    // Stay in contact with the game but don't fill your own territory.
    let near = 0, ownNear = 0, oppNear = 0;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      if (!game.onBoard(x + dx, y + dy) || (dx === 0 && dy === 0)) continue;
      const c = game.at(x + dx, y + dy);
      if (c !== EMPTY) { near++; c === color ? ownNear++ : oppNear++; }
    }
    if (!early && near === 0) score -= 6;
    if (oppNear === 0 && ownNear >= 4) score -= 15; // inside own area
    if (oppNear > 0 && ownNear > 0) score += 4; // contested

    score += (rand() - 0.5) * 30 * (1 - strength);
    if (!best || score > best.score) best = { x, y, score };
  }

  // Pass when there's nothing useful left, or the opponent passed and we're done.
  const lastPassed = game.moves.length > 0 && game.moves[game.moves.length - 1].type === "pass";
  const threshold = stonesOnBoard > total * 0.45 ? 0 : -20;
  if (!best || best.score < threshold || (lastPassed && best.score < 10 && stonesOnBoard > total * 0.3)) return { type: "pass" };
  return { type: "play", x: best.x, y: best.y };
}

/** An empty point whose neighbours are all our colour (a basic eye). */
function isOwnEye(game: Game, p: number, color: Color) {
  for (const nb of game.neighbors(p)) if (game.board[nb] !== color) return false;
  // Also require most diagonals to be ours so we don't treat false eyes as real.
  const [x, y] = game.xy(p);
  let bad = 0, diag = 0;
  for (const [dx, dy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    if (!game.onBoard(x + dx, y + dy)) continue;
    diag++;
    if (game.at(x + dx, y + dy) === other(color)) bad++;
  }
  return diag === 4 ? bad <= 1 : bad === 0;
}

/** Map a level id to a 0..1 strength for the simple AI. */
export function simpleStrength(levelId: string): number {
  const order = ["20k", "15k", "12k", "9k", "6k", "3k", "1k", "2d", "5d", "9d", "max"];
  const i = order.indexOf(levelId);
  return i < 0 ? 0.5 : i / (order.length - 1);
}
