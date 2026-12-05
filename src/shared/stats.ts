// Player statistics from match history, including an estimated rank.
import { BLACK, Color } from "./go.js";

export interface StatGame {
  date: number;
  level: string;
  opponent?: string;
  /** Two players on one device, or a game loaded from a file: not counted in your stats. */
  local?: boolean;
  winner: Color | null;
  aiColor: Color;
  size: number;
  handicap: number;
  accuracy?: number;
}

/** Rank as a number: 1 kyu = -1, 1 dan = 0, so one step = one rank. */
export function rankValue(levelId: string): number | null {
  if (levelId === "max") return 12;
  const m = /^(\d+)([kd])$/.exec(levelId);
  if (!m) return null;
  const n = Number(m[1]);
  return m[2] === "k" ? -n : n - 1;
}

export function rankLabel(v: number): string {
  const r = Math.round(v);
  if (r >= 9) return "9 dan or stronger";
  if (r >= 0) return `${r + 1} dan`;
  if (r <= -25) return "25 kyu or weaker";
  return `${-r} kyu`;
}

/** How many ranks one handicap stone is worth, by board size. */
const STONE_RANKS: Record<number, number> = { 9: 3, 13: 2, 19: 1 };
/** Smaller boards say less about strength. */
const SIZE_WEIGHT: Record<number, number> = { 9: 0.5, 13: 0.75, 19: 1 };
/** Logistic scale: two ranks apart, the weaker player wins about 19% of even games. */
const SCALE = 1.4;

export interface RankEstimate { value: number; label: string; low: string; high: string; games: number }

/**
 * Estimated rank from recent games against the computer: the rank that best
 * explains the wins and losses at each level (a maximum-likelihood fit), with a
 * gentle pull toward the levels played so a winning streak doesn't run off.
 */
export function estimateRank(all: StatGame[], recent = 30): RankEstimate | null {
  const games = all
    .filter((g) => !g.opponent && !g.local && g.winner !== null && rankValue(g.level) !== null)
    .sort((a, b) => b.date - a.date)
    .slice(0, recent);
  if (games.length < 5) return null;
  const pts = games.map((g) => {
    const you = g.aiColor === BLACK ? 1 : 0; // 0 = you're Black
    let L = rankValue(g.level)!;
    // Handicap stones go to Black: they help you if you're Black, the computer otherwise.
    const h = g.handicap > 1 ? g.handicap : 0;
    const stone = STONE_RANKS[g.size] ?? 1;
    L += (you === 0 ? -1 : 1) * h * stone;
    return { L, won: g.winner !== g.aiColor, w: SIZE_WEIGHT[g.size] ?? 1 };
  });
  const mean = pts.reduce((s, p) => s + p.L, 0) / pts.length;
  const ll = (v: number) => {
    let sum = -((v - mean) ** 2) / (2 * 6 ** 2); // prior
    for (const p of pts) {
      const z = (v - p.L) / SCALE;
      sum += p.w * (p.won ? -Math.log1p(Math.exp(-z)) : -Math.log1p(Math.exp(z)));
    }
    return sum;
  };
  let best = -30, bestLl = -Infinity;
  const grid: [number, number][] = [];
  for (let v = -30; v <= 13; v += 0.25) {
    const l = ll(v);
    grid.push([v, l]);
    if (l > bestLl) { bestLl = l; best = v; }
  }
  // A plausible range: ranks whose fit is within 2 log-units of the best.
  const ok = grid.filter(([, l]) => l >= bestLl - 2).map(([v]) => v);
  return { value: best, label: rankLabel(best), low: rankLabel(Math.min(...ok)), high: rankLabel(Math.max(...ok)), games: games.length };
}

export interface Record3 { wins: number; losses: number; draws: number }
const rec = (): Record3 => ({ wins: 0, losses: 0, draws: 0 });
function add(r: Record3, g: StatGame) {
  if (g.winner === null) r.draws++;
  else if (g.winner === g.aiColor) r.losses++;
  else r.wins++;
}

export interface Summary {
  total: Record3;
  byLevel: { level: string; rec: Record3 }[];
  byFriend: { name: string; rec: Record3 }[];
  /** Average accuracy of the last 10 reviewed games, and of the 10 before. */
  accuracy: { recent: number; earlier: number | null; count: number } | null;
}

export function summarize(games: StatGame[], levelOrder: string[]): Summary {
  const total = rec();
  const levels = new Map<string, Record3>(), friends = new Map<string, Record3>();
  games = games.filter((g) => !g.local);
  for (const g of games) {
    add(total, g);
    if (g.opponent) {
      if (!friends.has(g.opponent)) friends.set(g.opponent, rec());
      add(friends.get(g.opponent)!, g);
    } else {
      if (!levels.has(g.level)) levels.set(g.level, rec());
      add(levels.get(g.level)!, g);
    }
  }
  const reviewed = games.filter((g) => typeof g.accuracy === "number").sort((a, b) => b.date - a.date);
  const avg = (xs: StatGame[]) => Math.round(xs.reduce((s, g) => s + g.accuracy!, 0) / xs.length);
  return {
    total,
    byLevel: [...levels].sort((a, b) => levelOrder.indexOf(a[0]) - levelOrder.indexOf(b[0])).map(([level, r]) => ({ level, rec: r })),
    byFriend: [...friends].sort((a, b) => (b[1].wins + b[1].losses) - (a[1].wins + a[1].losses)).map(([name, r]) => ({ name, rec: r })),
    accuracy: reviewed.length
      ? { recent: avg(reviewed.slice(0, 10)), earlier: reviewed.length > 10 ? avg(reviewed.slice(10, 20)) : null, count: Math.min(10, reviewed.length) }
      : null,
  };
}
