// KataGo running on the device, through the browser engine from web-katrain
// (MIT, see src/katrain/LICENSE). Loaded on demand so the rest of the app works
// even where this can't run.
import { getKataGoEngineClient, resetKataGoEngineClientForTests } from "../katrain/engine/katago/client";
import {
  blendHumanChosenMove, chooseIndexWithTemperature, interpolateEarly, humanBotPresets,
  type HumanChosenCandidate,
} from "../katrain/engine/katago/chosenMove";
import type { BoardState, Move as KMove, Player } from "../katrain/types";
import { Game, BLACK, WHITE, EMPTY } from "../shared/go";
import { AiEngine, AiMove, EngineStatus, findLevel } from "../client/engine";
import type { TurnAnalysis, Point } from "../shared/review";
import { parseCoordName } from "../shared/go";

/** Search size per position for game review: enough to judge moves, quick enough for a whole game. */
const REVIEW_VISITS: Record<number, [strong: number, small: number]> = { 9: [120, 220], 13: [90, 160], 19: [64, 120] };
/**
 * Positions sent to the graphics chip at once with the full-strength network. The
 * chip also draws the screen, so big batches of a big network can lock the display
 * up; small ones keep each job short.
 */
const STRONG_BATCH = 4;
/** Longest a single request may take before KataGo is treated as stuck and restarted. */
const STUCK_MS = { move: 120_000, review: 75_000, score: 60_000 };

export interface KataGoUrls {
  /** Small bundled network: runs the search for the human-style levels. */
  small: string;
  /** Human-style network, if downloaded. */
  human: string | null;
  /** Full-strength network, if downloaded. */
  strong: string | null;
}

/** Visits (search size) per move. KataGo's own human-bot config uses 40. */
const HUMAN_VISITS = 40;
const FULL_VISITS = 600;

const toPlayer = (c: number): Player => (c === BLACK ? "black" : "white");

function boardState(game: Game): BoardState {
  const n = game.size;
  const rows: BoardState = [];
  for (let y = 0; y < n; y++) {
    const row: (Player | null)[] = [];
    for (let x = 0; x < n; x++) {
      const c = game.board[y * n + x];
      row.push(c === EMPTY ? null : toPlayer(c));
    }
    rows.push(row);
  }
  return rows;
}

function moveHistory(game: Game): KMove[] {
  return game.moves.map((m) => (m.type === "pass"
    ? { x: -1, y: -1, player: toPlayer(m.color) }
    : { x: m.x, y: m.y, player: toPlayer(m.color) }));
}

export class KataGoEngine implements AiEngine {
  readonly kind = "katago" as const;
  private client = getKataGoEngineClient();
  private backend = "";
  private ready = false;
  /** Main network last used, so scoring doesn't make the engine swap networks. */
  private lastModel = "";

  constructor(private urls: KataGoUrls) {}

  async init(): Promise<void> {
    await this.client.init(this.urls.small);
    this.lastModel = this.urls.small;
    this.backend = this.client.getEngineInfo().backend || "";
    this.ready = true;
  }

  setUrls(urls: KataGoUrls) { this.urls = urls; }

  /**
   * Start a fresh KataGo worker. A worker can die mid-task (the browser reclaiming
   * memory or the GPU, e.g. when the screen turns off); the old one then rejects
   * every request, so it has to be replaced.
   */
  async restart(): Promise<void> {
    resetKataGoEngineClientForTests();
    this.client = getKataGoEngineClient();
    this.ready = false;
    await this.client.init(this.urls.small);
    this.lastModel = this.urls.small;
    this.backend = this.client.getEngineInfo().backend || this.backend;
    this.ready = true;
  }

  /**
   * Run a request; if KataGo fails or stops answering, restart it and try once more.
   * A stuck graphics chip never reports an error, so a timer catches that case.
   */
  private async withRetry<T>(fn: () => Promise<T>, stuckMs: number): Promise<T> {
    try {
      return await this.watch(fn(), stuckMs);
    } catch (first) {
      console.warn("KataGo request failed, restarting the engine:", first);
      await this.restart();
      return this.watch(fn(), stuckMs);
    }
  }

  private watch<T>(p: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stuck = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("KataGo stopped responding")), ms);
    });
    return Promise.race([p, stuck]).finally(() => clearTimeout(timer));
  }

  /** Set when full-strength review stalled twice; review then uses the small network. */
  private lightReview = false;

  /** Switch review to the small network. Returns false if it was already on it. */
  useLightReview(): boolean {
    if (this.lightReview || !this.urls.strong) return false;
    this.lightReview = true;
    return true;
  }

  status(): EngineStatus {
    if (!this.ready) return { state: "loading", message: "Starting KataGo…" };
    const gpu = this.backend === "webgpu" ? "graphics chip (WebGPU)" : this.backend === "wasm" ? "processor (WebAssembly)" : this.backend;
    return { state: "ready", message: `KataGo running on the ${gpu}.`, backend: this.backend };
  }

  levelAvailable(levelId: string) {
    const level = findLevel(levelId);
    return level.profile ? !!this.urls.human : !!this.urls.strong;
  }

  private base(game: Game) {
    // The engine works out the ko point (and its recent-move inputs) from the earlier
    // boards; without them it may suggest retaking a ko straight away.
    const prev = game.moves.length ? new Game(game.settings, game.moves.slice(0, -1)) : null;
    const prev2 = game.moves.length > 1 ? new Game(game.settings, game.moves.slice(0, -2)) : null;
    return {
      board: boardState(game),
      ...(prev ? { previousBoard: boardState(prev) } : {}),
      ...(prev2 ? { previousPreviousBoard: boardState(prev2) } : {}),
      currentPlayer: toPlayer(game.toMove),
      moveHistory: moveHistory(game),
      komi: game.settings.komi,
      rules: game.settings.rules,
      analysisPvLen: 1,
      reuseTree: false,
      nnRandomize: true,
    } as const;
  }

  async genmove(game: Game, levelId: string): Promise<AiMove> {
    const level = findLevel(levelId);
    if (!level.profile) return this.fullStrength(game);
    if (!this.urls.human) throw new Error("The human-style network isn't downloaded yet.");

    const preset = humanBotPresets.imitate;
    const n = game.size;
    const humanUrl = this.urls.human;
    const profile = level.profile;
    const analysis = await this.withRetry(() => this.client.analyze({
      ...this.base(game),
      modelUrl: (this.lastModel = this.urls.small),
      visits: HUMAN_VISITS,
      topK: 50,
      ownershipMode: "none",
      humanModelUrl: humanUrl,
      humanSlProfile: profile,
      humanSlRootExploreProb: preset.rootExploreProbWeightless,
    }), STUCK_MS.move);
    const human = analysis.humanPolicy;
    if (!human) throw new Error("KataGo didn't return a human-style policy.");

    // One candidate per legal point (plus pass), as in KataGo's play selection.
    const searched = new Map<number, { psv: number; utility: number | null }>();
    for (const m of analysis.moves) {
      const idx = m.x < 0 ? n * n : m.y * n + m.x;
      searched.set(idx, { psv: m.playSelectionValue ?? m.visits, utility: m.utility ?? null });
    }
    const indices: number[] = [];
    const candidates: HumanChosenCandidate[] = [];
    for (let i = 0; i <= n * n; i++) {
      const prob = human[i] ?? -1;
      const s = searched.get(i);
      if (prob < 0 && !s) continue; // illegal and unsearched
      if (i < n * n && !game.isLegal(i % n, Math.floor(i / n))) continue;
      indices.push(i);
      candidates.push({ playSelectionValue: s?.psv ?? 0, humanProb: Math.max(0, prob), utility: s?.utility ?? null, isPass: i === n * n });
    }
    const values = blendHumanChosenMove({ candidates, playerToMove: toPlayer(game.toMove), params: preset });
    const temperature = interpolateEarly({
      halflife: preset.temperatureHalflife, earlyValue: preset.temperatureEarly, value: preset.temperature,
      turnNumber: game.moves.length, boardWidth: n, boardHeight: n,
    });
    const pick = chooseIndexWithTemperature(values, temperature, preset.temperatureOnlyBelowProb);
    const idx = pick < 0 ? n * n : indices[pick]!;
    if (idx === n * n) return { type: "pass" };
    return { type: "play", x: idx % n, y: Math.floor(idx / n) };
  }

  private async fullStrength(game: Game): Promise<AiMove> {
    if (!this.urls.strong) throw new Error("The full-strength network isn't downloaded yet.");
    const analysis = await this.withRetry(() => this.client.analyze({
      ...this.base(game), modelUrl: (this.lastModel = this.urls.strong!), visits: FULL_VISITS, topK: 5, ownershipMode: "none",
      batchSize: STRONG_BATCH,
    }), STUCK_MS.move);
    const best = analysis.moves.find((m) => m.order === 0) || analysis.moves[0];
    if (!best || best.x < 0) return { type: "pass" };
    return { type: "play", x: best.x, y: best.y };
  }

  async analyze(game: Game, humanProfile: string | null): Promise<TurnAnalysis> {
    const n = game.size;
    // The full-strength network judges positions much better; the small one is the fallback.
    const strong = !!this.urls.strong && !this.lightReview;
    const visits = (REVIEW_VISITS[n] || REVIEW_VISITS[19])[strong ? 0 : 1];
    const useHuman = !!(humanProfile && this.urls.human);
    const a = await this.withRetry(() => this.client.analyze({
      ...this.base(game),
      modelUrl: (this.lastModel = strong ? this.urls.strong! : this.urls.small),
      visits,
      topK: 8,
      analysisPvLen: 10,
      ownershipMode: "root",
      // Smaller batches take longer per position, so allow a bit more time to reach the visits.
      ...(strong ? { batchSize: STRONG_BATCH, maxTimeMs: 2500 } : {}),
      ...(useHuman ? { humanModelUrl: this.urls.human!, humanSlProfile: humanProfile! } : {}),
    }), STUCK_MS.review);
    const r1 = (x: number) => Math.round(x * 10) / 10;
    const candidates = a.moves
      .slice()
      .sort((p, q) => p.order - q.order)
      // Never suggest a move the rules here don't allow (ko, superko).
      .filter((m) => m.x < 0 || game.isLegal(m.x, m.y))
      .slice(0, 8)
      .map((m) => ({
        move: (m.x < 0 ? null : [m.x, m.y]) as Point,
        scoreLead: r1(m.scoreLead),
        winrate: Math.round(m.winRate * 1000) / 1000,
        humanPrior: typeof m.humanPrior === "number" ? Math.round(m.humanPrior * 1000) / 1000 : null,
        pv: (m.pv || []).slice(0, 10).map((v) => toPoint(v, n)),
      }));
    const own = a.ownership && a.ownership.length >= n * n
      ? Array.from(a.ownership.slice(0, n * n), (v) => Math.round(v * 100) / 100) : null;
    return {
      turn: game.moves.length,
      scoreLead: r1(a.rootScoreLead),
      winrate: Math.round(a.rootWinRate * 1000) / 1000,
      candidates,
      ownership: own,
    };
  }

  async deadStones(game: Game): Promise<number[]> {
    const model = this.lastModel || this.urls.small;
    const analysis = await this.withRetry(() => this.client.analyze({
      ...this.base(game), modelUrl: model, visits: 64, topK: 1, ownershipMode: "root",
      ...(model === this.urls.strong ? { batchSize: STRONG_BATCH } : {}),
    }), STUCK_MS.score);
    const own = analysis.ownership;
    const dead: number[] = [];
    for (let p = 0; p < game.board.length; p++) {
      const c = game.board[p];
      if (c === EMPTY) continue;
      const v = own[p] ?? 0; // +1 = Black owns, -1 = White owns
      if ((c === BLACK && v < -0.4) || (c === WHITE && v > 0.4)) dead.push(p);
    }
    return dead;
  }
}

export function toPoint(v: string, size: number): Point {
  if (!v || v.toLowerCase() === "pass") return null;
  return parseCoordName(v, size);
}

export async function createKataGoEngine(urls: KataGoUrls): Promise<KataGoEngine> {
  const engine = new KataGoEngine(urls);
  await engine.init();
  return engine;
}
