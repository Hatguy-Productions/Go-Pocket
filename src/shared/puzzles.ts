// Puzzles from your own mistakes, with spaced repetition. Adapted from the PC version.
import { BLACK, Color, GameSettings, Move } from "./go.js";
import { TurnAnalysis, Point, reviewMove, dropIllegalCandidates } from "./review.js";

export interface Puzzle {
  /** gameId + ":" + move number. */
  id: string;
  gameId: string;
  /** When the game was played (ms). */
  gameDate: number;
  /** The move number that was a mistake (the puzzle position is just before it). */
  k: number;
  settings: GameSettings;
  /** Moves leading up to the puzzle position, encoded (see history.encodeMoves). */
  moves: string;
  color: Color;
  /** What was actually played. */
  played: Point;
  /** Points the played move lost. */
  loss: number;
  /** KataGo's best move and expected continuation. */
  best: Point;
  bestPv: Point[];
  /** Black's expected lead after the best move (for judging other answers). */
  bestLead: number;
  /** Moves accepted as correct without asking KataGo again. */
  answers: Point[];
  // Spaced repetition
  due: number;
  intervalDays: number;
  streak: number;
  attempts: number;
  correct: number;
  mastered: boolean;
}

/** A mistake must cost at least this many points to become a puzzle. */
export const PUZZLE_MIN_LOSS = 5;
/** Answers within this many points of KataGo's best count as correct. */
export const PUZZLE_TOLERANCE = 2;
export const PUZZLES_PER_GAME = 5;
/** Correct first tries in a row (spread over days) before a puzzle is retired. */
export const MASTERED_STREAK = 4;

const DAY = 24 * 60 * 60 * 1000;
export const samePoint = (a: Point, b: Point) => (a === null || b === null ? a === b : a[0] === b[0] && a[1] === b[1]);

/** Turn a reviewed game into puzzles for the player's colour. */
export function makePuzzles(
  game: { id: string; date: number; settings: GameSettings; moves: Move[] },
  turns: (TurnAnalysis | null)[], color: Color, encode: (m: Move[]) => string, now = Date.now(),
): Puzzle[] {
  dropIllegalCandidates(game.settings, game.moves, turns);
  const out: Puzzle[] = [];
  for (let k = 1; k <= game.moves.length; k++) {
    if (!turns[k - 1] || !turns[k]) continue;
    const mr = reviewMove(game.moves, turns as TurnAnalysis[], k);
    if (!mr || mr.color !== color || mr.loss < PUZZLE_MIN_LOSS) continue;
    if (!mr.best || mr.best.move === null || mr.verdict === "best") continue;
    const before = turns[k - 1]!;
    // Skip positions that were already completely lost or won: little to learn there.
    const moverWin = mr.color === BLACK ? before.winrate : 1 - before.winrate;
    if (moverWin < 0.02 || moverWin > 0.995) continue;
    const sign = mr.color === BLACK ? 1 : -1;
    const answers = before.candidates
      .filter((c) => c.move !== null && (mr.best!.scoreLead - c.scoreLead) * sign <= PUZZLE_TOLERANCE)
      .map((c) => c.move);
    out.push({
      id: `${game.id}:${k}`, gameId: game.id, gameDate: game.date, k,
      settings: game.settings, moves: encode(game.moves.slice(0, k - 1)), color: mr.color,
      played: mr.move, loss: mr.loss, best: mr.best.move, bestPv: mr.best.pv, bestLead: mr.best.scoreLead, answers,
      due: now, intervalDays: 0, streak: 0, attempts: 0, correct: 0, mastered: false,
    });
  }
  // Keep the biggest mistakes, in game order.
  return out.sort((a, b) => b.loss - a.loss).slice(0, PUZZLES_PER_GAME).sort((a, b) => a.k - b.k);
}

/** Update spaced-repetition fields after the first attempt in a session. */
export function schedule(p: Puzzle, correct: boolean, now = Date.now()): Puzzle {
  const next = { ...p, attempts: p.attempts + 1 };
  if (correct) {
    next.correct = p.correct + 1;
    next.streak = p.streak + 1;
    next.intervalDays = p.streak === 0 ? 3 : Math.min(60, Math.round(Math.max(1, p.intervalDays) * 2.5));
    next.mastered = next.streak >= MASTERED_STREAK;
  } else {
    next.streak = 0;
    next.intervalDays = 1;
  }
  next.due = now + next.intervalDays * DAY;
  return next;
}
