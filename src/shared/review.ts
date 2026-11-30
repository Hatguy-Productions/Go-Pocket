// Types and scoring helpers for game review. Shared by server and browser.
import { Color, BLACK, Move } from "./go.js";

export type Point = [number, number] | null; // null = pass

export interface Candidate {
  move: Point;
  /** Black's expected lead in points if this move is played. */
  scoreLead: number;
  /** Black's winrate (0-1) if this move is played. */
  winrate: number;
  /** How likely a player of the chosen rank is to play this move (0-1), if known. */
  humanPrior: number | null;
  /** KataGo's expected continuation, starting with this move. */
  pv: Point[];
}

export interface TurnAnalysis {
  turn: number;
  /** Black's expected lead in points (negative = White ahead). */
  scoreLead: number;
  /** Black's winrate, 0-1. */
  winrate: number;
  /** KataGo's top candidates, best first. */
  candidates: Candidate[];
  /** Per point, -1 (White) .. +1 (Black), row-major from top-left. */
  ownership: number[] | null;
}

export interface ReviewStatus {
  id: string;
  status: "running" | "done" | "error";
  done: number;
  total: number;
  error?: string;
  turns?: TurnAnalysis[];
}

/** Ranks offered for "explain for a player of…". */
export const REVIEW_RANKS = ["20k", "15k", "12k", "9k", "6k", "3k", "1k", "2d"] as const;
export const DEFAULT_REVIEW_RANK = "20k";

export type Verdict = "best" | "good" | "inaccuracy" | "mistake" | "blunder";

export const VERDICT_LABEL: Record<Verdict, string> = {
  best: "Best move", good: "Good move", inaccuracy: "Inaccuracy", mistake: "Mistake", blunder: "Blunder",
};

/** Point thresholds, set for learners: small losses aren't worth worrying about yet. */
export function verdictFor(loss: number, wasTopMove: boolean): Verdict {
  if (wasTopMove) return "best";
  if (loss < 2) return "good";
  if (loss < 5) return "inaccuracy";
  if (loss < 10) return "mistake";
  return "blunder";
}

export interface MoveReview {
  /** Move number, 1-based (move k turns position k-1 into position k). */
  k: number;
  color: Color;
  move: Point;
  /** Points this move lost compared to the position before it (never negative). */
  loss: number;
  verdict: Verdict;
  best: Candidate | null;
  /** A strong move that players of the chosen rank actually tend to find. */
  easier: Candidate | null;
}

const samePoint = (a: Point, b: Point) => (a === null || b === null ? a === b : a[0] === b[0] && a[1] === b[1]);

export function reviewMove(moves: Move[], turns: TurnAnalysis[], k: number): MoveReview | null {
  const m = moves[k - 1];
  const before = turns[k - 1], after = turns[k];
  if (!m || !before || !after) return null;
  const sign = m.color === BLACK ? 1 : -1;
  const loss = Math.max(0, (before.scoreLead - after.scoreLead) * sign);
  const move: Point = m.type === "pass" ? null : [m.x, m.y];
  const best = before.candidates[0] || null;
  const wasTop = !!best && samePoint(best.move, move);
  // An "easier" alternative: close to the best move in value, and commonly
  // played by people of the chosen rank, when the best move itself is rarely found.
  let easier: Candidate | null = null;
  if (best && !wasTop && (best.humanPrior ?? 1) < 0.1) {
    for (const c of before.candidates.slice(1)) {
      if (samePoint(c.move, move)) continue;
      const gap = (best.scoreLead - c.scoreLead) * sign;
      if (gap <= 2 && (c.humanPrior ?? 0) >= 0.1) { easier = c; break; }
    }
  }
  return { k, color: m.color, move, loss: Math.round(loss * 10) / 10, verdict: verdictFor(loss, wasTop), best, easier };
}
