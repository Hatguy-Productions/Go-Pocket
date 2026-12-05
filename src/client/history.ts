// Match history: finished games and their reviews, kept on the device in IndexedDB.
// Games are stored in a compact text form so hundreds fit in a few megabytes.
import type { Color, GameSettings, Move } from "../shared/go.js";
import { BLACK, WHITE } from "../shared/go.js";
import type { TurnAnalysis, Candidate, Point } from "../shared/review.js";
import type { Puzzle } from "../shared/puzzles.js";
import { dbName } from "./profile.js";

export interface Accuracy { you: number; cpu: number }

/** One finished game, as listed in Match history. */
export interface HistoryGame {
  id: string;
  /** When the game finished (ms since 1970). */
  date: number;
  settings: GameSettings;
  aiColor: Color;
  level: string;
  /** For games against a friend online: their name. */
  opponent?: string;
  /** Two players on this device. */
  local?: boolean;
  /** Loaded from an SGF file (not your game: no stats or puzzles). */
  imported?: boolean;
  blackName?: string;
  whiteName?: string;
  /** The result as written in the file, e.g. "B+3.5". */
  resultText?: string;
  /** Who won (null = draw) and how. */
  winner: Color | null;
  reason: "resign" | "score";
  /** Winning margin in points, for scored games. */
  margin: number | null;
  moveCount: number;
  /** Moves, 2 characters each (see encodeMoves). */
  moves: string;
  /** Set once the game has been fully reviewed. */
  accuracy?: Accuracy;
  /** Analysed positions so far (for "review in progress"). */
  reviewed?: number;
  /** Puzzles made from this game (set once the review is complete). */
  puzzles?: number;
  /** Stored size in bytes, game plus review, for the storage display. */
  bytes: number;
}

// ---------- Compact encoding ----------
// A point is two letters, as in SGF ("aa" = top-left); lowercase for Black, uppercase
// for White. Pass is "tt"/"TT".
const L = "abcdefghijklmnopqrs";

function pt(p: Point): string {
  return p ? L[p[0]] + L[p[1]] : "tt";
}
function unpt(s: string, i: number): Point {
  const a = s.charCodeAt(i) - 97, b = s.charCodeAt(i + 1) - 97;
  return a === 19 && b === 19 ? null : [a, b];
}

export function encodeMoves(moves: Move[]): string {
  return moves.map((m) => {
    const s = m.type === "pass" ? "tt" : L[m.x] + L[m.y];
    return m.color === WHITE ? s.toUpperCase() : s;
  }).join("");
}

export function decodeMoves(s: string): Move[] {
  const out: Move[] = [];
  for (let i = 0; i + 1 < s.length; i += 2) {
    const pair = s.slice(i, i + 2);
    const color: Color = pair === pair.toUpperCase() ? WHITE : BLACK;
    const p = unpt(pair.toLowerCase(), 0);
    out.push(p ? { color, type: "play", x: p[0], y: p[1] } : { color, type: "pass" });
  }
  return out;
}

/**
 * One analysed position as a short string:
 *   lead|winrate‰|ownership|cand;cand;…
 * ownership: one character per point, value -1..1 mapped to "0".."z"-ish range (char 40 + 0..80);
 * cand: move,lead,winrate‰,human‰ (or empty),pv (2 letters per point).
 */
function encodeTurn(t: TurnAnalysis | null): string | null {
  if (!t) return null;
  const own = t.ownership ? t.ownership.map((v) => String.fromCharCode(40 + Math.round((Math.max(-1, Math.min(1, v)) + 1) * 40))).join("") : "";
  const cands = t.candidates.map((c) => [
    pt(c.move), c.scoreLead, Math.round(c.winrate * 1000),
    c.humanPrior === null ? "" : Math.round(c.humanPrior * 1000),
    c.pv.map(pt).join(""),
  ].join(",")).join(";");
  return [t.scoreLead, Math.round(t.winrate * 1000), own, cands].join("|");
}

function decodeTurn(s: string | null, turn: number): TurnAnalysis | null {
  if (!s) return null;
  // Ownership characters never include "|", so splitting is safe (char 40..120 excludes 124).
  const [lead, wr, own, cands] = s.split("|");
  const ownership = own ? Array.from(own, (ch) => Math.round(((ch.charCodeAt(0) - 40) / 40 - 1) * 100) / 100) : null;
  const candidates: Candidate[] = cands ? cands.split(";").map((c) => {
    const [mv, cl, cw, hp, pv] = c.split(",");
    const pvPts: Point[] = [];
    for (let i = 0; i + 1 < (pv || "").length; i += 2) pvPts.push(unpt(pv, i));
    return {
      move: unpt(mv, 0), scoreLead: Number(cl), winrate: Number(cw) / 1000,
      humanPrior: hp === "" ? null : Number(hp) / 1000, pv: pvPts,
    };
  }) : [];
  return { turn, scoreLead: Number(lead), winrate: Number(wr) / 1000, candidates, ownership };
}

export function encodeTurns(turns: (TurnAnalysis | null)[]): (string | null)[] {
  return turns.map(encodeTurn);
}
export function decodeTurns(enc: (string | null)[]): (TurnAnalysis | null)[] {
  return enc.map((s, i) => decodeTurn(s, i));
}

// ---------- IndexedDB ----------
const GAMES = "games";
const REVIEWS = "reviews";
const PUZZLES = "puzzles";
let dbPromise: Promise<IDBDatabase> | null = null;

/** The current profile's database. */
function db(): Promise<IDBDatabase> {
  if (!dbPromise) dbPromise = openDb(dbName()).catch((e) => { dbPromise = null; throw e; });
  return dbPromise;
}

function openDb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 2);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains(GAMES)) d.createObjectStore(GAMES, { keyPath: "id" });
        if (!d.objectStoreNames.contains(REVIEWS)) d.createObjectStore(REVIEWS);
        if (!d.objectStoreNames.contains(PUZZLES)) d.createObjectStore(PUZZLES, { keyPath: "id" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
function result<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const textBytes = (s: string) => s.length; // stored text is plain ASCII

/** All saved games, newest first. */
export async function listGames(): Promise<HistoryGame[]> {
  const d = await db();
  const all = await result(d.transaction(GAMES).objectStore(GAMES).getAll() as IDBRequest<HistoryGame[]>);
  return all.sort((a, b) => b.date - a.date);
}

export async function getGame(id: string): Promise<HistoryGame | null> {
  const d = await db();
  return (await result(d.transaction(GAMES).objectStore(GAMES).get(id) as IDBRequest<HistoryGame | undefined>)) ?? null;
}

/** Save a finished game, then drop the oldest games beyond `keep`. */
export async function addGame(g: Omit<HistoryGame, "id" | "bytes">, keep: number): Promise<HistoryGame> {
  const rec: HistoryGame = { ...g, id: `${g.date.toString(36)}-${Math.random().toString(36).slice(2, 7)}`, bytes: 0 };
  rec.bytes = 200 + textBytes(rec.moves);
  const d = await db();
  const tx = d.transaction(GAMES, "readwrite");
  tx.objectStore(GAMES).put(rec);
  await done(tx);
  await prune(keep);
  return rec;
}

export async function prune(keep: number): Promise<number> {
  const games = await listGames();
  const extra = games.slice(keep);
  if (!extra.length) return 0;
  const d = await db();
  const tx = d.transaction([GAMES, REVIEWS], "readwrite");
  for (const g of extra) { tx.objectStore(GAMES).delete(g.id); tx.objectStore(REVIEWS).delete(g.id); }
  await done(tx);
  return extra.length;
}

/** Delete a game, its review and its puzzles. */
export async function deleteGame(id: string): Promise<void> {
  const d = await db();
  const own = (await listPuzzles()).filter((p) => p.gameId === id);
  const tx = d.transaction([GAMES, REVIEWS, PUZZLES], "readwrite");
  tx.objectStore(GAMES).delete(id);
  tx.objectStore(REVIEWS).delete(id);
  for (const p of own) tx.objectStore(PUZZLES).delete(p.id);
  await done(tx);
}

/** Delete all games and reviews (puzzles are kept unless `puzzlesToo`). */
export async function deleteAll(puzzlesToo = true): Promise<void> {
  const d = await db();
  const tx = d.transaction([GAMES, REVIEWS, PUZZLES], "readwrite");
  tx.objectStore(GAMES).clear();
  tx.objectStore(REVIEWS).clear();
  if (puzzlesToo) tx.objectStore(PUZZLES).clear();
  await done(tx);
}

// ---------- Puzzles ----------
// Puzzles keep their own copy of the position, so they outlive old games dropped
// by the "Games kept" limit.

export async function listPuzzles(): Promise<Puzzle[]> {
  const d = await db();
  return result(d.transaction(PUZZLES).objectStore(PUZZLES).getAll() as IDBRequest<Puzzle[]>);
}

export async function savePuzzle(p: Puzzle): Promise<void> {
  const d = await db();
  const tx = d.transaction(PUZZLES, "readwrite");
  tx.objectStore(PUZZLES).put(p);
  await done(tx);
}

/** Store the puzzles made from a game (once), and note the count on the game. */
export async function addPuzzles(gameId: string, list: Puzzle[]): Promise<void> {
  const d = await db();
  const tx = d.transaction([GAMES, PUZZLES], "readwrite");
  const store = tx.objectStore(PUZZLES);
  for (const p of list) store.put(p);
  const games = tx.objectStore(GAMES);
  const g = await result(games.get(gameId) as IDBRequest<HistoryGame | undefined>);
  if (g) { g.puzzles = list.length; games.put(g); }
  await done(tx);
}

export async function loadReview(id: string): Promise<(TurnAnalysis | null)[] | null> {
  const d = await db();
  const enc = await result(d.transaction(REVIEWS).objectStore(REVIEWS).get(id) as IDBRequest<(string | null)[] | undefined>);
  return enc ? decodeTurns(enc) : null;
}

/** Save review progress, and the accuracy once it's complete. */
export async function saveReview(id: string, turns: (TurnAnalysis | null)[], accuracy: Accuracy | null): Promise<void> {
  const d = await db();
  const enc = encodeTurns(turns);
  const tx = d.transaction([GAMES, REVIEWS], "readwrite");
  const games = tx.objectStore(GAMES);
  const g = await result(games.get(id) as IDBRequest<HistoryGame | undefined>);
  if (!g) { tx.abort(); return; } // the game was deleted meanwhile
  tx.objectStore(REVIEWS).put(enc, id);
  g.reviewed = turns.filter(Boolean).length;
  if (accuracy) g.accuracy = accuracy;
  g.bytes = 200 + textBytes(g.moves) + enc.reduce((n, s) => n + (s ? textBytes(s) : 0), 0);
  games.put(g);
  await done(tx);
}

// ---------- Backup and restore ----------
export interface ProfileData {
  games: HistoryGame[];
  /** Encoded reviews by game id. */
  reviews: Record<string, (string | null)[]>;
  puzzles: Puzzle[];
}

/** Everything in the current profile's database. */
export async function dumpAll(): Promise<ProfileData> {
  const d = await db();
  const tx = d.transaction([GAMES, REVIEWS, PUZZLES]);
  const games = await result(tx.objectStore(GAMES).getAll() as IDBRequest<HistoryGame[]>);
  const keys = await result(tx.objectStore(REVIEWS).getAllKeys());
  const vals = await result(tx.objectStore(REVIEWS).getAll() as IDBRequest<(string | null)[][]>);
  const puzzles = await result(tx.objectStore(PUZZLES).getAll() as IDBRequest<Puzzle[]>);
  const reviews: Record<string, (string | null)[]> = {};
  keys.forEach((k, i) => { reviews[String(k)] = vals[i]; });
  return { games, reviews, puzzles };
}

/** Fill another profile's (empty) database from a backup. */
export async function loadInto(profileDb: string, data: ProfileData): Promise<void> {
  const d = await openDb(profileDb);
  try {
    const tx = d.transaction([GAMES, REVIEWS, PUZZLES], "readwrite");
    for (const g of data.games) if (g && typeof g.id === "string" && typeof g.moves === "string") tx.objectStore(GAMES).put(g);
    for (const [id, enc] of Object.entries(data.reviews)) if (Array.isArray(enc)) tx.objectStore(REVIEWS).put(enc, id);
    for (const p of data.puzzles) if (p && typeof p.id === "string") tx.objectStore(PUZZLES).put(p);
    await done(tx);
  } finally {
    d.close();
  }
}
