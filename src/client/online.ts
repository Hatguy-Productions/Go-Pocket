// Online games: the messages two Go Pocket apps send each other, and how they
// agree on the game after a dropped connection.
import type { Color, GameSettings, Move } from "../shared/go.js";

export const PROTOCOL = 1;

export type Msg =
  /** Guest introduces itself (sent whenever it connects and has no game yet). */
  | { t: "hello"; v: number; name: string }
  /** Host starts the game. */
  | { t: "start"; v: number; name: string; settings: GameSettings; hostColor: Color }
  /** Full game state, sent after every (re)connection so both sides agree. */
  | { t: "state"; v: number; name: string; settings: GameSettings; hostColor: Color; moves: string; phase: "playing" | "scoring" | "over"; dead: number[]; accepted: boolean; resignedBy: Color | null }
  /** Ask for the other side's state (something didn't line up). */
  | { t: "state?" }
  /** A move; n = how many moves were already played. */
  | { t: "move"; n: number; x?: number; y?: number; pass?: true }
  | { t: "resign"; color: Color }
  /** Dead stones while scoring (whole set). */
  | { t: "dead"; dead: number[] }
  /** Accept the score with this set of dead stones. */
  | { t: "accept"; dead: number[] }
  /** Go back to playing from scoring. */
  | { t: "resume" }
  /** Ask to take back your last move (n = moves played including it). */
  | { t: "undo?"; n: number }
  | { t: "undo!"; n: number; ok: boolean }
  /** Leaving for good (after the game). */
  | { t: "bye" }
  /** Ask for another game with colours swapped, and the answer. */
  | { t: "rematch?" }
  | { t: "rematch!"; ok: boolean };

export function isMsg(x: unknown): x is Msg {
  return !!x && typeof x === "object" && typeof (x as { t?: unknown }).t === "string";
}

const sameMove = (a: Move, b: Move) =>
  a.color === b.color && a.type === b.type && (a.type === "pass" || (b.type === "play" && a.x === b.x && a.y === b.y));

/**
 * After reconnecting, whose move list wins? Only one player moves at a time, so
 * normally one list is the other plus some moves the other side missed: the longer
 * one wins. If they really disagree (after an undo that only one side saw), the
 * host's list wins.
 */
export function mergeMoves(mine: Move[], theirs: Move[], iAmHost: boolean): "keep" | "adopt" {
  const n = Math.min(mine.length, theirs.length);
  let prefix = true;
  for (let i = 0; i < n; i++) if (!sameMove(mine[i], theirs[i])) { prefix = false; break; }
  if (prefix) return theirs.length > mine.length ? "adopt" : "keep";
  return iAmHost ? "keep" : "adopt";
}

export const sameSet = (a: number[], b: number[]) => {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((x) => s.has(x));
};

/** A friendly default name. */
export function defaultName(): string {
  return `Player ${Math.floor(1000 + Math.random() * 9000)}`;
}
export function cleanName(s: string): string {
  return s.replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 16);
}
