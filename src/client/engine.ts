// The computer opponent. KataGo (running on the device) when its networks are
// available; otherwise a small built-in AI so the app always works.
import { Game, Color } from "../shared/go.js";
import { simpleMove } from "./simpleai.js";
import type { TurnAnalysis } from "../shared/review.js";

export type AiMove = { type: "play"; x: number; y: number } | { type: "pass" } | { type: "resign" };

export interface AiLevel {
  id: string;
  label: string;
  /** KataGo humanSLProfile, or null for full-strength search. */
  profile: string | null;
}

/** Ranks the human-style network supports (see KataGo's humanSLProfile). */
export const AI_LEVELS: AiLevel[] = [
  { id: "20k", label: "Beginner · 20 kyu", profile: "rank_20k" },
  { id: "15k", label: "Novice · 15 kyu", profile: "rank_15k" },
  { id: "10k", label: "Casual · 10 kyu", profile: "rank_10k" },
  { id: "8k", label: "Club · 8 kyu", profile: "rank_8k" },
  { id: "5k", label: "Intermediate · 5 kyu", profile: "rank_5k" },
  { id: "3k", label: "Strong club · 3 kyu", profile: "rank_3k" },
  { id: "1k", label: "1 kyu", profile: "rank_1k" },
  { id: "1d", label: "1 dan", profile: "rank_1d" },
  { id: "3d", label: "3 dan", profile: "rank_3d" },
  { id: "5d", label: "5 dan", profile: "rank_5d" },
  { id: "7d", label: "7 dan", profile: "rank_7d" },
  { id: "9d", label: "9 dan", profile: "rank_9d" },
  { id: "max", label: "Full strength (superhuman)", profile: null },
];
export const DEFAULT_LEVEL = "15k";
export const findLevel = (id: string | undefined) =>
  AI_LEVELS.find((l) => l.id === id) || AI_LEVELS.find((l) => l.id === DEFAULT_LEVEL)!;

export interface EngineStatus {
  /** "ready" = KataGo loaded; "simple" = using the built-in AI. */
  state: "loading" | "ready" | "simple" | "error";
  message: string;
  backend?: string;
}

export interface AiEngine {
  readonly kind: "katago" | "simple";
  status(): EngineStatus;
  /** Choose a move for the side to play. */
  genmove(game: Game, levelId: string): Promise<AiMove>;
  /** Board indices of stones that look dead (for scoring). */
  deadStones(game: Game): Promise<number[]>;
  /** Whether this level can be played right now (Full strength needs the big network). */
  levelAvailable(levelId: string): boolean;
  /**
   * Analyze one position for game review. `humanProfile` (e.g. "rank_15k") adds how
   * likely a player of that rank is to find each move, when the human network is available.
   */
  analyze(game: Game, humanProfile: string | null): Promise<TurnAnalysis>;
  /** Fall back to a lighter review network after repeated stalls; false if there's nothing lighter. */
  useLightReview?(): boolean;
}

/** Fallback AI: weak, instant, needs no downloads. */
export class SimpleEngine implements AiEngine {
  readonly kind = "simple" as const;
  constructor(private reason = "Using the built-in AI.") {}
  status(): EngineStatus { return { state: "simple", message: this.reason }; }
  levelAvailable() { return true; }
  async genmove(game: Game, levelId: string): Promise<AiMove> {
    const i = Math.max(0, AI_LEVELS.findIndex((l) => l.id === levelId));
    return simpleMove(game, game.toMove as Color, i / (AI_LEVELS.length - 1));
  }
  async deadStones(): Promise<number[]> { return []; }
  async analyze(): Promise<TurnAnalysis> { throw new Error("Game review needs KataGo."); }
}
