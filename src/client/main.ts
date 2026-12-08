// Go Pocket: play Go against KataGo on the device, with touch or a controller.
import {
  Game, GameSettings, Move, Color, BLACK, WHITE, EMPTY, other, colorName, defaultKomi,
  normalizeSettings, GameResult, ScoreResult, Rules, coordName,
} from "../shared/go.js";
import {
  playStone as playStoneSound, unlockAudio, isMuted, setMuted,
  getSoundSettings, setSoundSettings, resetSoundSettings, SoundSettings, DEFAULT_SOUND,
} from "./sound.js";
import { BOARD_STYLES, STONE_STYLES, getStyle, setStyle, applyStyle, stoneDefs, drawStone } from "./styles.js";
import { AiEngine, SimpleEngine, AI_LEVELS, DEFAULT_LEVEL, findLevel } from "./engine.js";
/** The "Opponent" choice for two people sharing the device. */
const LOCAL = "local";
import { NETWORKS, NetworkId, isDownloaded, downloadNetwork, deleteNetwork, networkUrl, storageEstimate } from "./networks.js";
import { startInput, PadButton, getSwapAB, setSwapAB, padBackJustPressed } from "./gamepad.js";
import { TurnAnalysis, MoveReview, Candidate, Point, VERDICT_LABEL, reviewMove, accuracyFor, dropIllegalCandidates } from "../shared/review.js";
import * as matches from "./history.js";
import type { HistoryGame } from "./history.js";
import { Puzzle, makePuzzles, schedule, samePoint, PUZZLE_TOLERANCE } from "../shared/puzzles.js";
import { LESSONS, parseBoard, judge, Parsed, Outcome } from "./lessons.js";
import { rumble, getRumble, setRumble, rumbleSupport, RumbleLevel } from "./rumble.js";
import { GameLink, newCode, newToken, cleanCode, validCode, Role, LinkStatus, LinkError } from "./net.js";
import { Msg, isMsg, mergeMoves, sameSet, defaultName, cleanName, PROTOCOL } from "./online.js";
import * as profiles from "./profile.js";
import { pkey } from "./profile.js";
import { estimateRank, summarize, StatGame } from "../shared/stats.js";
import { toSgf, fromSgf, parseResult } from "../shared/sgf.js";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const SVG_NS = "http://www.w3.org/2000/svg";
/** The computer never replies sooner than this. */
const AI_MIN_THINK_MS = 3000;

// ---------- Storage ----------
// Per-person settings go to the current profile's storage (see profile.ts).
const store = {
  get<T>(k: string): T | null { try { const v = localStorage.getItem(pkey(k)); return v ? JSON.parse(v) : null; } catch { return null; } },
  set(k: string, v: unknown) { try { localStorage.setItem(pkey(k), JSON.stringify(v)); } catch { /* ignore */ } },
  del(k: string) { try { localStorage.removeItem(pkey(k)); } catch { /* ignore */ } },
};

// ---------- State ----------
type Phase = "playing" | "scoring" | "over";
interface Session {
  settings: GameSettings;
  moves: Move[];
  phase: Phase;
  dead: number[];
  result: GameResult | null;
  aiColor: Color;
  level: string;
  /** Match-history id, once the finished game has been saved there. */
  historyId?: string;
  /** Set for games against a friend online (aiColor is then the friend's colour). */
  online?: OnlineInfo;
  /** Two players taking turns on this device. */
  local?: boolean;
}
interface OnlineInfo {
  code: string;
  role: Role;
  token: string;
  oppName: string;
  myAccepted: boolean;
  theirAccepted: boolean;
  resignedBy: Color | null;
}
interface Prefs { level: string; size: number; color: "black" | "white" | "random"; handicap: number; rules: Rules; komi: number | null }

let session: Session | null = store.get<Session>("pocket.game");
let game = new Game({ size: (session?.settings.size ?? 19) as 9 | 13 | 19 });
let prefs: Prefs = { level: DEFAULT_LEVEL, size: 19, color: "black", handicap: 0, rules: "chinese", komi: null, ...(store.get<Prefs>("pocket.prefs") || {}) };
type View = "home" | "game" | "settings" | "review" | "history" | "puzzles" | "lessons" | "friend" | "profile";
let view: View = "home";

// If startup fails, say so on screen (with the reason) instead of leaving dead buttons.
let booted = false;
window.addEventListener("error", (e) => {
  if (booted || document.getElementById("boot-error")) return;
  const box = document.createElement("div");
  box.id = "boot-error";
  box.style.cssText = "position:fixed;left:8px;right:8px;bottom:8px;z-index:99;background:#43291f;color:#f4f1ea;padding:10px 12px;border-radius:10px;font:14px/1.4 system-ui,sans-serif";
  box.textContent = `Go Pocket didn't start properly. Refresh the page, or close and reopen the app. If it keeps happening, send this to Claude: ${e.message}`;
  document.body.appendChild(box);
});

// ---------- Offline support and updates ----------
// Registered first thing, so that even if something later in startup fails,
// the app still finds and switches to a newer (fixed) version by itself.
if ("serviceWorker" in navigator && location.protocol !== "file:") {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register(new URL("sw.js", document.baseURI))
    .then((reg) => {
      // Look for updates whenever the app comes back to the foreground (when online).
      document.addEventListener("visibilitychange", () => { if (!document.hidden && navigator.onLine) void reg.update().catch(() => undefined); });
    })
    .catch((e) => console.warn("Service worker:", e));
  // A new version finished installing in the background.
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController) return; // first install, nothing to switch
    let midGame = false;
    try { midGame = view === "game" && session?.phase === "playing"; } catch { /* startup didn't finish */ }
    if (midGame) toast("Go Pocket was updated. Close and reopen it to use the new version (your game is saved).", 7000);
    else location.reload();
  });
}

let settingsReturn: View = "home";
let engine: AiEngine = new SimpleEngine("Starting…");
let katago: (AiEngine & { setUrls(u: unknown): void }) | null = null;
let thinking = false;
let aiRequest = 0;
let cursor: [number, number] = [9, 9];
let usingPad = false;
let showCoords = store.get<boolean>("pocket.coords") ?? false;
/**
 * Text on stones sits on its baseline, moved down by half the height of a digit or
 * capital letter (about 0.355 of the font size in common fonts). Unlike "centre the
 * text", this doesn't depend on each font's spacing above and below, so it looks
 * centred on every device.
 */
const DIGIT_MIDDLE = 0.355;
/** The same for review labels and numbers, which are 0.42 units tall (see style.css). */
const LABEL_DY = 0.42 * DIGIT_MIDDLE;
/** Move numbers on stones in game review: off, the last 10 moves, or every move. */
type MoveNums = "off" | "last" | "all";
let moveNums: MoveNums = store.get<MoveNums>("pocket.movenums") ?? "off";
const MOVENUM_LABEL: Record<MoveNums, string> = { off: "Off", last: "Last 10 moves", all: "All moves" };
function cycleMoveNums() {
  moveNums = moveNums === "off" ? "last" : moveNums === "last" ? "all" : "off";
  store.set("pocket.movenums", moveNums);
  renderBoard();
}
let hover: [number, number] | null = null;

// Touch screens: how a tap turns into a stone. On a 19×19 board a point is
// smaller than a fingertip, so by default the first tap only shows the stone and
// a second tap on the same point plays it.
type TouchMode = "tap" | "confirm" | "drag";
type TouchSizes = "19" | "13" | "all";
let touchMode: TouchMode = store.get<TouchMode>("pocket.touchmode") ?? "confirm";
let touchSizes: TouchSizes = store.get<TouchSizes>("pocket.touchsizes") ?? "19";
let keepAwake = store.get<boolean>("pocket.awake") ?? true;
/** A stone shown but not played yet ("tap twice"), tied to the position it was shown in. */
let pending: { x: number; y: number; g: Game; len: number } | null = null;
/** The point a finger is aiming at while it slides over the board. */
let aim: [number, number] | null = null;
/** How many finished games Match history keeps (oldest are dropped first). */
const KEEP_OPTIONS = [50, 100, 200, 500, 1000];
let keepGames = store.get<number>("pocket.keep") ?? 200;

const saveSession = () => (session ? store.set("pocket.game", session) : store.del("pocket.game"));
const savePrefs = () => store.set("pocket.prefs", prefs);

// ---------- Helpers ----------
let toastTimer = 0;
function toast(msg: string, ms = 3200) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), ms);
}

function svg(tag: string, attrs: Record<string, string | number>, parent?: Element) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  parent?.appendChild(el);
  return el;
}

/** Controller-friendly confirm dialog. */
function confirmBox(text: string): Promise<boolean> {
  return new Promise((resolve) => {
    $("confirm-text").textContent = text;
    openOverlay("confirm");
    const done = (v: boolean) => { closeOverlay("confirm"); resolve(v); };
    $("confirm-yes").onclick = () => done(true);
    $("confirm-no").onclick = () => done(false);
    focusFirst($("confirm"), "#confirm-no");
  });
}

// ---------- Views and overlays ----------
let overlayStack: string[] = [];
function show(v: View) {
  view = v;
  document.body.dataset.view = v;
  pending = null; aim = null;
  for (const id of ["home", "game", "settings", "review", "history", "puzzles", "lessons", "friend", "profile"]) $(id).hidden = id !== v;
  render();
  if (usingPad) focusFirst($(v));
}
function openOverlay(id: string) {
  $(id).hidden = false;
  overlayStack = overlayStack.filter((x) => x !== id).concat(id);
  if (usingPad || id === "menu" || id === "confirm") focusFirst($(id));
}
function closeOverlay(id: string) {
  $(id).hidden = true;
  overlayStack = overlayStack.filter((x) => x !== id);
}
const topOverlay = () => overlayStack[overlayStack.length - 1] || null;

/** Stone click, plus a rumble (stronger when stones are captured). */
function playStone(captured = 0) {
  playStoneSound(captured);
  rumble(captured ? "capture" : "stone");
}

// ---------- Board ----------
const boardEl = $("board");

function starPoints(n: number): [number, number][] {
  if (n === 9) return [[2, 2], [6, 2], [2, 6], [6, 6], [4, 4]];
  const e = 3, m = (n - 1) / 2, h = n - 4;
  if (n === 13) return [[e, e], [h, e], [e, h], [h, h], [m, m]];
  return [e, m, h].flatMap((x) => [e, m, h].map((y) => [x, y] as [number, number]));
}

function renderBoard() {
  const practiceView = (view === "puzzles" || view === "lessons") && !!practice;
  const g = view === "review" && review ? review.view : view === "history" && historyPreview ? historyPreview : practiceView ? practice!.game : game;
  const n = g.size;
  // Without coordinates the margin shrinks to just past the edge stones, so the
  // grid and stones get bigger.
  const m = showCoords ? 1 : 0.58;
  const root = svg("svg", { viewBox: `${-m} ${-m} ${n - 1 + 2 * m} ${n - 1 + 2 * m}`, role: "img" });
  stoneDefs(svg("defs", {}, root));
  svg("rect", { x: -m, y: -m, width: n - 1 + 2 * m, height: n - 1 + 2 * m, rx: 0.25, class: "b-wood" }, root);
  for (let i = 0; i < n; i++) {
    svg("line", { x1: 0, y1: i, x2: n - 1, y2: i, class: "b-line" }, root);
    svg("line", { x1: i, y1: 0, x2: i, y2: n - 1, class: "b-line" }, root);
  }
  for (const [x, y] of starPoints(n)) svg("circle", { cx: x, cy: y, r: n === 19 ? 0.1 : 0.09, class: "b-star" }, root);
  const letters = "ABCDEFGHJKLMNOPQRST";
  if (showCoords) for (let i = 0; i < n; i++) {
    for (const y of [-0.62, n - 0.38]) svg("text", { x: i, y, class: "b-coord" }, root).textContent = letters[i];
    for (const x of [-0.62, n - 0.38]) svg("text", { x, y: i, class: "b-coord" }, root).textContent = String(n - i);
  }
  const inGame = view === "game" && session;
  const dead = new Set(inGame ? session!.dead : []);
  const scoring = inGame && (session!.phase === "scoring" || (session!.phase === "over" && session!.result?.reason === "score"));
  const score = scoring ? g.score(dead) : null;

  for (let p = 0; p < n * n; p++) {
    const c = g.board[p];
    if (c === EMPTY) continue;
    const [x, y] = g.xy(p);
    const grp = svg("g", { class: dead.has(p) ? "b-dead" : "" }, root);
    drawStone(grp, x, y, c === BLACK, p);
    if (dead.has(p)) {
      svg("line", { x1: x - 0.2, y1: y - 0.2, x2: x + 0.2, y2: y + 0.2, class: "b-x" }, root);
      svg("line", { x1: x + 0.2, y1: y - 0.2, x2: x - 0.2, y2: y + 0.2, class: "b-x" }, root);
    }
  }
  if (score) {
    for (let p = 0; p < n * n; p++) {
      const owner = score.ownership[p];
      if (owner === EMPTY || (g.board[p] !== EMPTY && !dead.has(p))) continue;
      const [x, y] = g.xy(p);
      svg("rect", { x: x - 0.14, y: y - 0.14, width: 0.28, height: 0.28, class: owner === BLACK ? "b-terr-black" : "b-terr-white" }, root);
    }
  }
  // Move numbers (game review only): the move that put each stone there.
  const pvShown = view === "review" && review?.showPv;
  const numbered = new Set<number>();
  if (view === "review" && moveNums !== "off" && !pvShown && g.moves.length) {
    const from = moveNums === "last" ? Math.max(0, g.moves.length - 10) : 0;
    const at = new Map<number, number>();
    g.moves.forEach((mv, i) => { if (mv.type === "play") at.set(g.idx(mv.x, mv.y), i + 1); });
    for (const [p, num] of at) {
      if (num <= from || g.board[p] === EMPTY || dead.has(p)) continue;
      const [x, y] = g.xy(p);
      numbered.add(p);
      const fs = num >= 100 ? 0.38 : 0.48;
      svg("text", {
        x, y: y + fs * DIGIT_MIDDLE, class: "b-num", "font-size": fs,
        fill: g.board[p] === BLACK ? "#f4f1ea" : "#1b1a18",
      }, root).textContent = String(num);
    }
  }
  if (view === "review" && review) drawReviewOverlay(root, g);
  if (practiceView) practice!.overlay?.(root, g);
  const last = g.moves[g.moves.length - 1];
  if (last && last.type === "play" && g.at(last.x, last.y) !== EMPTY && !pvShown) {
    // With numbers showing, mark the last move by colouring its number instead of a ring.
    if (numbered.has(g.idx(last.x, last.y))) {
      svg("circle", { cx: last.x, cy: last.y, r: 0.47, class: "b-last-num" }, root);
    } else {
      svg("circle", { cx: last.x, cy: last.y, r: 0.22, class: "b-last", stroke: g.at(last.x, last.y) === BLACK ? "#fff" : "#000" }, root);
    }
  }
  // Ghost stone (mouse hover or controller cursor) and the controller cursor box.
  const target = usingPad ? cursor : hover;
  if (inGame && target && canPlayAt(target[0], target[1])) {
    svg("circle", { cx: target[0], cy: target[1], r: 0.45, class: "b-ghost", fill: g.toMove === BLACK ? "#000" : "#fff" }, root);
  }
  const tt = touchTarget();
  if (tt && aim) {
    // Sliding a finger: light up the row and column, and show the stone above the finger.
    const [ax, ay] = aim;
    svg("line", { x1: -0.5, y1: ay, x2: n - 0.5, y2: ay, class: "b-aim" }, root);
    svg("line", { x1: ax, y1: -0.5, x2: ax, y2: n - 0.5, class: "b-aim" }, root);
    if (tt.legal(ax, ay)) svg("circle", { cx: ax, cy: ay, r: 0.45, class: "b-ghost b-aiming", fill: tt.color === BLACK ? "#000" : "#fff" }, root);
    else svg("rect", { x: ax - 0.5, y: ay - 0.5, width: 1, height: 1, rx: 0.15, class: "b-cursor b-cursor-bad" }, root);
  } else if (tt && pendingOk(tt)) {
    const { x: px, y: py } = pending!;
    drawStone(svg("g", { class: "b-pending" }, root), px, py, tt.color === BLACK, g.idx(px, py));
    svg("circle", { cx: px, cy: py, r: 0.5, class: "b-pending-ring" }, root);
  }
  showAimLabel(tt, n);
  $("place").hidden = !(view === "game" && tt && !aim && pendingOk(tt));
  updateWakeLock();
  if (practiceView && practice!.active && !topOverlay()) {
    const pc = practice!;
    if (target && g.isLegal(target[0], target[1], pc.color)) {
      svg("circle", { cx: target[0], cy: target[1], r: 0.45, class: "b-ghost", fill: pc.color === BLACK ? "#000" : "#fff" }, root);
    }
    if (usingPad) {
      const [cx, cy] = cursor;
      svg("rect", { x: cx - 0.5, y: cy - 0.5, width: 1, height: 1, rx: 0.15, class: `b-cursor${g.isLegal(cx, cy, pc.color) ? "" : " b-cursor-bad"}` }, root);
    }
  }
  if (inGame && usingPad && !topOverlay() && session!.phase !== "over") {
    const [cx, cy] = cursor;
    const ok = session!.phase === "scoring" ? g.at(cx, cy) !== EMPTY : canPlayAt(cx, cy);
    svg("rect", { x: cx - 0.5, y: cy - 0.5, width: 1, height: 1, rx: 0.15, class: `b-cursor${ok ? "" : " b-cursor-bad"}` }, root);
  }
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    svg("rect", { x: x - 0.5, y: y - 0.5, width: 1, height: 1, class: "b-hit", "data-x": x, "data-y": y }, root);
  }
  boardEl.replaceChildren(root);
}

boardEl.addEventListener("click", (e) => {
  const t = e.target as Element;
  if (!t.classList.contains("b-hit")) return;
  if (performance.now() < touchClickUntil) return; // already handled as a touch

  setPadMode(false);
  unlockAudio();
  onPoint(Number(t.getAttribute("data-x")), Number(t.getAttribute("data-y")));
});
boardEl.addEventListener("mousemove", (e) => {
  const t = e.target as Element;
  const next: [number, number] | null = t.classList.contains("b-hit") ? [Number(t.getAttribute("data-x")), Number(t.getAttribute("data-y"))] : null;
  if (String(next) !== String(hover)) { hover = next; renderBoard(); }
});
boardEl.addEventListener("mouseleave", () => { hover = null; renderBoard(); });

// ---------- Touch placement ----------
/** How far above the fingertip the stone is shown while sliding (CSS pixels). */
const AIM_UP = 48;
let touchClickUntil = 0;
let touch: { id: number; sx: number; sy: number; dragging: boolean; mode: TouchMode } | null = null;

/** The board a tap would play on right now, if any, with its legality check. */
function touchTarget(): { g: Game; color: Color; legal(x: number, y: number): boolean } | null {
  if (topOverlay() || usingPad) return null;
  if ((view === "puzzles" || view === "lessons") && practice?.active) {
    const pc = practice;
    return { g: pc.game, color: pc.color, legal: (x, y) => pc.game.isLegal(x, y, pc.color) };
  }
  if (view === "game" && session?.phase === "playing") return { g: game, color: game.toMove, legal: canPlayAt };
  return null;
}
function pendingOk(t: { g: Game; legal(x: number, y: number): boolean }) {
  const ok = !!pending && pending.g === t.g && pending.len === t.g.moves.length && t.legal(pending.x, pending.y);
  if (!ok) pending = null;
  return ok;
}
function modeFor(size: number): TouchMode {
  if (touchMode === "tap") return "tap";
  const applies = touchSizes === "all" || size >= (touchSizes === "13" ? 13 : 19);
  return applies ? touchMode : "tap";
}
/** Board point under a screen position (snapping to the edge lines if just outside them). */
function pointAt(cx: number, cy: number, n: number): [number, number] | null {
  const el = boardEl.querySelector("svg");
  const m = el?.getScreenCTM();
  if (!m) return null;
  const p = new DOMPoint(cx, cy).matrixTransform(m.inverse());
  if (p.x < -0.75 || p.y < -0.75 || p.x > n - 0.25 || p.y > n - 0.25) return null;
  const clamp = (v: number) => Math.min(n - 1, Math.max(0, Math.round(v)));
  return [clamp(p.x), clamp(p.y)];
}
function touchPlay(x: number, y: number) {
  pending = null;
  aim = null;
  onPoint(x, y);
  renderBoard();
}
function showAimLabel(t: ReturnType<typeof touchTarget>, n: number) {
  const lab = $("aim-label");
  const text = t && aim ? coordName(aim[0], aim[1], n)
    : t && pending ? `${coordName(pending.x, pending.y, n)} · tap again to place` : "";
  lab.hidden = !text;
  if (!text) return;
  lab.textContent = text;
  // Keep the label away from the finger: at the top unless aiming near the top.
  const y = aim ? aim[1] : pending!.y;
  lab.classList.toggle("bottom", y < n / 3);
}
$("place").onclick = () => { if (pending) touchPlay(pending.x, pending.y); };

boardEl.addEventListener("pointerdown", (e) => {
  if (e.pointerType === "mouse" || touch) return;
  if (usingPad) setPadMode(false);
  const t = touchTarget();
  if (!t) return;
  unlockAudio();
  const mode = modeFor(t.g.size);
  touch = { id: e.pointerId, sx: e.clientX, sy: e.clientY, dragging: mode === "drag", mode };
  try { boardEl.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  if (touch.dragging) { aim = pointAt(e.clientX, e.clientY - AIM_UP, t.g.size); renderBoard(); }
});
boardEl.addEventListener("pointermove", (e) => {
  if (!touch || e.pointerId !== touch.id) return;
  const t = touchTarget();
  if (!t) return;
  if (!touch.dragging && Math.hypot(e.clientX - touch.sx, e.clientY - touch.sy) > 12) touch.dragging = true;
  if (!touch.dragging) return;
  const next = pointAt(e.clientX, e.clientY - AIM_UP, t.g.size);
  if (String(next) !== String(aim)) { aim = next; renderBoard(); }
});
boardEl.addEventListener("pointerup", (e) => {
  if (!touch || e.pointerId !== touch.id) return;
  const { dragging, mode } = touch;
  touch = null;
  touchClickUntil = performance.now() + 700;
  const t = touchTarget();
  if (!t) { aim = null; return renderBoard(); }
  const pt = dragging ? aim : pointAt(e.clientX, e.clientY, t.g.size);
  aim = null;
  if (!pt || !t.legal(pt[0], pt[1])) { pending = null; return renderBoard(); }
  const [x, y] = pt;
  if (mode === "tap" || mode === "drag") return touchPlay(x, y);
  // Tap twice: the second tap on the shown stone plays it. Sliding and lifting only moves the shown stone.
  if (!dragging && pending && pending.x === x && pending.y === y && pendingOk(t)) return touchPlay(x, y);
  pending = { x, y, g: t.g, len: t.g.moves.length };
  renderBoard();
});
boardEl.addEventListener("pointercancel", (e) => {
  if (!touch || e.pointerId !== touch.id) return;
  touch = null; aim = null; renderBoard();
});

// ---------- Keep the screen on ----------
// While a game or a review is under way, stop the phone dimming and locking.
let wakeLock: { release(): Promise<void>; addEventListener(t: string, f: () => void): void } | null = null;
let wakeWanted = false;
function updateWakeLock() {
  const want = keepAwake && !document.hidden && (
    (view === "game" && !!session && session.phase !== "over") || (view === "review" && !!review?.running) || thinking);
  if (want === wakeWanted) return;
  wakeWanted = want;
  const wl = (navigator as unknown as { wakeLock?: { request(t: "screen"): Promise<NonNullable<typeof wakeLock>> } }).wakeLock;
  if (want) {
    wl?.request("screen").then((l) => {
      if (!wakeWanted) return void l.release().catch(() => undefined);
      wakeLock = l;
      l.addEventListener("release", () => { if (wakeLock === l) { wakeLock = null; wakeWanted = false; } });
    }).catch(() => { wakeWanted = false; });
  } else {
    void wakeLock?.release().catch(() => undefined);
    wakeLock = null;
  }
}
// The phone drops the lock when the app is hidden; ask again when it comes back.
document.addEventListener("visibilitychange", () => { if (document.hidden) { wakeWanted = false; wakeLock = null; } updateWakeLock(); });

// ---------- Game flow ----------
/** The colour this device is playing (in a two-player game: whoever's turn it is). */
const humanColor = () => (session!.local ? game.toMove : other(session!.aiColor));
const myTurn = () => !!session && session.phase === "playing" && !thinking && game.toMove === humanColor();
function canPlayAt(x: number, y: number) { return myTurn() && game.isLegal(x, y); }

function onPoint(x: number, y: number) {
  if ((view === "puzzles" || view === "lessons") && practice?.active && !topOverlay()) return practice.onPoint(x, y);
  if (!session || view !== "game" || topOverlay()) return;
  if (session.phase === "scoring") {
    if (game.at(x, y) === EMPTY) return;
    session.dead = [...game.toggleDead(new Set(session.dead), x, y)];
    if (session.online) {
      session.online.myAccepted = false;
      session.online.theirAccepted = false;
      netSend({ t: "dead", dead: session.dead });
    }
    saveSession();
    return render();
  }
  if (session.phase !== "playing") return;
  if (!myTurn()) return toast(thinking ? "The computer is thinking…" : session.online ? `It's ${session.online.oppName}'s move` : "Not your turn");
  const r = game.play(x, y);
  if (!r.ok) return toast(r.error);
  playStone(r.captured.length);
  afterMove();
}

function afterMove() {
  const s = session!;
  s.moves = game.moves.slice();
  const last = game.moves[game.moves.length - 1];
  if (s.online && last && last.color === humanColor()) {
    const n = game.moves.length - 1;
    netSend(last.type === "pass" ? { t: "move", n, pass: true } : { t: "move", n, x: last.x, y: last.y });
  }
  if (game.bothPassed) void enterScoring();
  saveSession();
  render();
  void maybeAiMove();
}

async function maybeAiMove() {
  const s = session;
  if (!s || s.online || s.local || s.phase !== "playing" || game.toMove !== s.aiColor) return;
  const id = ++aiRequest;
  thinking = true;
  render();
  const started = Date.now();
  let move;
  try {
    move = await engine.genmove(game, s.level);
  } catch (e) {
    // If KataGo fails mid-game, fall back to the built-in AI rather than getting stuck.
    console.warn("AI move failed:", e);
    toast(`KataGo couldn't move (${(e as Error).message}). Using the built-in AI for this move.`, 5000);
    move = await new SimpleEngine().genmove(game, s.level);
  }
  const wait = AI_MIN_THINK_MS - (Date.now() - started);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  if (id !== aiRequest || session !== s) return;
  thinking = false;
  if (move.type === "resign") {
    s.result = { winner: humanColor(), reason: "resign" };
    s.phase = "over";
    finishGame(s);
    toast("The computer resigned.");
    return render();
  }
  if (move.type === "pass") { game.pass(s.aiColor); toast("The computer passed."); }
  else {
    const r = game.play(move.x, move.y, s.aiColor);
    if (!r.ok) { game.pass(s.aiColor); toast("The computer passed."); }
    else playStone(r.captured.length);
  }
  afterMove();
}

async function enterScoring() {
  const s = session!;
  s.phase = "scoring";
  s.dead = [];
  if (s.online) { s.online.myAccepted = false; s.online.theirAccepted = false; }
  if (usingPad) cursor = firstStone() ?? cursor;
  // Online, the host suggests the dead stones and the guest receives them.
  if (s.online?.role === "guest") return;
  const id = ++aiRequest;
  try {
    const dead = await engine.deadStones(game);
    if (id !== aiRequest || session !== s || s.phase !== "scoring") return;
    s.dead = dead;
    if (s.online) netSend({ t: "dead", dead });
    saveSession();
    render();
  } catch { /* mark by hand */ }
}
function firstStone(): [number, number] | null {
  const p = game.board.findIndex((c) => c !== EMPTY);
  return p < 0 ? null : game.xy(p);
}

function doPass() {
  if (!myTurn()) return;
  game.pass();
  toast("You passed.");
  afterMove();
}

function doUndo() {
  const s = session;
  if (!s || (s.phase !== "playing" && s.phase !== "scoring")) return;
  if (s.online) return askUndo();
  if (s.local) {
    if (!game.moves.length) return toast("Nothing to undo");
    game = game.undone(1);
    s.moves = game.moves.slice();
    s.phase = "playing";
    s.dead = [];
    saveSession();
    return render();
  }
  const human = humanColor();
  if (!game.moves.some((m) => m.color === human)) return toast("Nothing to undo");
  aiRequest++;
  thinking = false;
  let n = 0;
  for (let i = game.moves.length - 1; i >= 0; i--) { n++; if (game.moves[i].color === human) break; }
  game = game.undone(n);
  s.moves = game.moves.slice();
  s.phase = "playing";
  s.dead = [];
  saveSession();
  render();
  void maybeAiMove();
}

async function doResign() {
  const s = session;
  if (!s || s.phase === "over") return;
  if (!(await confirmBox(s.local ? `Resign for ${colorName(game.toMove)}?` : "Resign this game?"))) return;
  aiRequest++;
  thinking = false;
  s.result = { winner: s.local ? other(game.toMove) : s.aiColor, reason: "resign" };
  s.phase = "over";
  if (s.online) { s.online.resignedBy = humanColor(); netSend({ t: "resign", color: humanColor() }); }
  finishGame(s);
  render();
}

function acceptScore() {
  const s = session;
  if (!s || s.phase !== "scoring") return;
  if (s.online) {
    s.online.myAccepted = true;
    netSend({ t: "accept", dead: s.dead });
    saveSession();
    return maybeFinishOnlineScore();
  }
  const score = game.score(new Set(s.dead));
  s.result = { winner: score.winner, reason: "score", score };
  s.phase = "over";
  finishGame(s);
  render();
  if (usingPad) focusFirst($("over"));
}

function resumePlay(fromFriend = false) {
  const s = session;
  if (!s || s.phase !== "scoring") return;
  if (s.online && !fromFriend) netSend({ t: "resume" });
  if (s.online && fromFriend) toast(`${s.online.oppName} wants to keep playing.`);
  aiRequest++;
  s.phase = "playing";
  s.dead = [];
  game.consecutivePasses = 0;
  saveSession();
  render();
  void maybeAiMove();
}

/** Save a finished game to Match history. */
function finishGame(s: Session) {
  saveSession();
  if (s.result) rumble(s.local || s.result.winner === other(s.aiColor) ? "win" : "lose");
  void saveToHistory(s);
}

async function saveToHistory(s: Session): Promise<string | null> {
  if (s.historyId) return s.historyId;
  if (!s.result || !s.moves.length) return null;
  try {
    const rec = await matches.addGame({
      date: Date.now(), settings: s.settings, aiColor: s.aiColor, level: s.level,
      ...(s.online ? { opponent: s.online.oppName } : {}),
      ...(s.local ? { local: true } : {}),
      winner: s.result.winner, reason: s.result.reason,
      margin: s.result.reason === "score" ? Math.abs(s.result.score.margin) : null,
      moveCount: s.moves.length, moves: matches.encodeMoves(s.moves),
    }, keepGames);
    s.historyId = rec.id;
    if (session === s) saveSession();
    return rec.id;
  } catch (e) {
    console.warn("Couldn't save to match history:", e);
    return null;
  }
}

function startGame(fromPrefs = true) {
  const p = prefs;
  const settings = normalizeSettings({
    size: p.size as 9 | 13 | 19, rules: p.rules, handicap: p.handicap,
    komi: p.komi ?? defaultKomi(p.rules, p.handicap),
  });
  let color = p.color;
  if (color === "random") color = Math.random() < 0.5 ? "black" : "white";
  const human: Color = color === "white" ? WHITE : BLACK;
  void fromPrefs;
  const local = p.level === LOCAL;
  if (!local && !engine.levelAvailable(p.level) && engine.kind === "katago") {
    return askDownloadFor(p.level);
  }
  aiRequest++;
  thinking = false;
  leaveOnline();
  session = local
    // Two players: stored as if the device were Black, so reviews start from Black's view.
    ? { settings, moves: [], phase: "playing", dead: [], result: null, aiColor: WHITE, level: LOCAL, local: true }
    : { settings, moves: [], phase: "playing", dead: [], result: null, aiColor: other(human), level: p.level };
  game = new Game(settings);
  cursor = [Math.floor(settings.size / 2), Math.floor(settings.size / 2)];
  saveSession();
  show("game");
  void maybeAiMove();
}

function continueGame() {
  if (!session) return;
  try { game = new Game(session.settings, session.moves); }
  catch { session = null; saveSession(); return show("home"); }
  if (session.phase === "playing" && game.bothPassed) game.consecutivePasses = 0;
  cursor = [Math.floor(game.size / 2), Math.floor(game.size / 2)];
  if (session.online) openLink(session.online.code, session.online.role, session.online.token);
  show("game");
  void maybeAiMove();
}

// ---------- Rendering the panel ----------
function render() {
  renderBoard();
  if (view === "review") return renderReview();
  if (view === "history") return;
  if (view === "puzzles") return renderPuzzles();
  if (view === "lessons") return renderLessons();
  if (view === "home") renderHome();
  else if (view === "game") renderGame();
  else if (view === "settings") renderSettings();
}

interface CyclerDef { label: string; values: { v: string | number; label: string }[]; get(): string | number; set(v: string | number): void }
const CYCLERS: Record<string, () => CyclerDef> = {
  level: () => ({
    label: "Opponent",
    values: [...AI_LEVELS.map((l) => ({ v: l.id, label: l.label })), { v: LOCAL, label: "Two players on this device" }],
    get: () => prefs.level, set: (v) => (prefs.level = String(v)),
  }),
  size: () => ({
    label: "Board", values: [9, 13, 19].map((v) => ({ v, label: `${v}×${v}` })),
    get: () => prefs.size, set: (v) => (prefs.size = Number(v)),
  }),
  color: () => ({
    label: "You play", values: [{ v: "black", label: "Black" }, { v: "white", label: "White" }, { v: "random", label: "Random" }],
    get: () => prefs.color, set: (v) => (prefs.color = v as Prefs["color"]),
  }),
  handicap: () => ({
    label: "Handicap", values: [0, 2, 3, 4, 5, 6, 7, 8, 9].map((v) => ({ v, label: v ? `${v} stones (you get them)` : "None" })),
    get: () => prefs.handicap, set: (v) => { prefs.handicap = Number(v); prefs.komi = null; },
  }),
  rules: () => ({
    label: "Rules", values: [{ v: "chinese", label: "Chinese (area)" }, { v: "japanese", label: "Japanese (territory)" }],
    get: () => prefs.rules, set: (v) => { prefs.rules = v as Rules; prefs.komi = null; },
  }),
  movenums: () => ({
    label: "Move numbers in review", values: (["off", "last", "all"] as MoveNums[]).map((v) => ({ v, label: MOVENUM_LABEL[v] })),
    get: () => moveNums, set: (v) => { moveNums = v as MoveNums; store.set("pocket.movenums", moveNums); },
  }),
  touchmode: () => ({
    label: "Placing stones", values: [
      { v: "confirm", label: "Tap twice" }, { v: "drag", label: "Slide and lift" }, { v: "tap", label: "Tap once" }],
    get: () => touchMode, set: (v) => { touchMode = v as TouchMode; store.set("pocket.touchmode", touchMode); },
  }),
  touchsizes: () => ({
    label: "Use it on", values: [
      { v: "19", label: "19×19 only" }, { v: "13", label: "13×13 and 19×19" }, { v: "all", label: "All boards" }],
    get: () => touchSizes, set: (v) => { touchSizes = v as TouchSizes; store.set("pocket.touchsizes", touchSizes); },
  }),
  rumble: () => ({
    label: "Rumble", values: [{ v: 0, label: "Off" }, { v: 1, label: "Light" }, { v: 2, label: "Medium" }, { v: 3, label: "Strong" }],
    get: () => getRumble(), set: (v) => { setRumble(Number(v) as RumbleLevel); rumble("test"); },
  }),
  keep: () => ({
    label: "Games kept", values: KEEP_OPTIONS.map((v) => ({ v, label: `${v} newest` })),
    get: () => keepGames, set: (v) => { keepGames = Number(v); store.set("pocket.keep", keepGames); },
  }),
  komi: () => {
    const def = defaultKomi(prefs.rules, prefs.handicap);
    const vals = [-0.5, 0.5, 5.5, 6.5, 7.5].concat(def).filter((v, i, a) => a.indexOf(v) === i).sort((a, b) => a - b);
    return {
      label: "Komi", values: vals.map((v) => ({ v, label: v === def ? `${v} (standard)` : String(v) })),
      get: () => prefs.komi ?? def, set: (v) => (prefs.komi = Number(v) === def ? null : Number(v)),
    };
  },
};

function cycle(key: string, dir: 1 | -1) {
  const d = CYCLERS[key]();
  const i = d.values.findIndex((x) => x.v === d.get());
  const next = d.values[(i + dir + d.values.length) % d.values.length];
  d.set(next.v);
  // Handicap stones go to the weaker player: in this app, that's you as Black.
  if (key === "handicap" && prefs.handicap > 0) prefs.color = "black";
  savePrefs();
  renderHome();
  if (key === "size") { game = new Game({ size: prefs.size as 9 | 13 | 19 }); renderBoard(); }
  if (key === "keep") void applyKeep(dir);
  if (key === "touchmode" && view === "settings") renderSettings();
}

async function applyKeep(dir: number) {
  const games = await matches.listGames().catch(() => []);
  if (dir < 0 && games.length > keepGames) {
    if (!(await confirmBox(`Keep only the ${keepGames} newest games? The ${games.length - keepGames} oldest will be deleted.`))) {
      keepGames = KEEP_OPTIONS.find((v) => v >= games.length) ?? KEEP_OPTIONS[KEEP_OPTIONS.length - 1];
      store.set("pocket.keep", keepGames);
      renderHome();
      return renderHistoryStorage();
    }
    await matches.prune(keepGames).catch(() => undefined);
  }
  renderHistoryStorage();
}

function renderHome() {
  $("continue").hidden = !(session && session.phase !== "over" && (session.moves.length > 0 || !!session.online));
  renderCyclers();
  renderHomeNote();
}

function renderCyclers() {
  for (const el of document.querySelectorAll<HTMLElement>(".cycler")) {
    const key = el.dataset.key!;
    const d = CYCLERS[key]();
    if (!el.childElementCount) {
      el.innerHTML = `<span class="cyc-label"></span><button class="cyc-prev" tabindex="-1" aria-label="Previous">&#x25C0;</button><span class="cyc-value"></span><button class="cyc-next" tabindex="-1" aria-label="Next">&#x25B6;</button>`;
      el.querySelector<HTMLButtonElement>(".cyc-prev")!.onclick = (e) => { e.stopPropagation(); cycle(key, -1); };
      el.querySelector<HTMLButtonElement>(".cyc-next")!.onclick = (e) => { e.stopPropagation(); cycle(key, 1); };
    }
    el.querySelector(".cyc-label")!.textContent = d.label;
    el.querySelector(".cyc-value")!.textContent = d.values.find((x) => x.v === d.get())?.label ?? String(d.get());
  }
}
function renderHomeNote() {
  const level = findLevel(prefs.level);
  const note = $("level-note");
  const local = prefs.level === LOCAL;
  const colorCycler = document.querySelector<HTMLElement>('.cycler[data-key="color"]');
  if (colorCycler) colorCycler.hidden = local;
  if (local) { note.textContent = "Two people take turns on this device. Black goes first."; renderBadge(); return; }
  if (engine.kind === "simple") note.textContent = `${engine.status().message} The opponent is the simple built-in AI.`;
  else if (!engine.levelAvailable(level.id)) note.textContent = level.profile
    ? "This level needs the human-style network (about 99 MB, one-time download). Start will offer to download it."
    : "Full strength needs the full-strength network (about 96 MB, one-time download). Start will offer to download it.";
  else note.textContent = level.profile ? "KataGo imitates a player of this rank." : "KataGo at full strength. Expect to lose!";
  renderBadge();
}

function renderBadge() {
  const st = engine.status();
  const b = $("ai-badge");
  b.textContent = st.state === "ready" ? (st.backend === "webgpu" ? "KataGo · GPU" : "KataGo · CPU") : st.state === "loading" ? "Loading KataGo…" : "Built-in AI";
  b.className = `badge ${st.state === "ready" ? "ok" : st.state === "loading" ? "" : "warn"}`;
  b.title = st.message;
}

function renderGame() {
  const s = session;
  if (!s) return;
  const lv = findLevel(s.level);
  const levelShort = lv.profile ? lv.id.replace("k", " kyu").replace("d", " dan") : "Full";
  for (const c of [BLACK, WHITE] as Color[]) {
    const el = $(c === BLACK ? "p-black" : "p-white");
    el.querySelector(".pname")!.textContent = s.local ? colorName(c) : c === s.aiColor ? (s.online ? s.online.oppName : `CPU ${levelShort}`) : "You";
    el.title = s.local ? colorName(c) : c === s.aiColor ? (s.online ? `${s.online.oppName} (online)` : `Computer: ${lv.label}`) : "You";
    const caps = game.captures[c];
    el.querySelector(".caps")!.textContent = caps ? `+${caps}` : "";
    el.classList.toggle("turn", s.phase === "playing" && game.toMove === c);
  }
  const st = $("status");
  st.classList.toggle("thinking", thinking);
  st.textContent = statusText();
  const last = game.moves[game.moves.length - 1];
  const mv = $("move-num");
  mv.textContent = game.moves.length ? `Move ${game.moves.length}` : `${s.settings.rules === "chinese" ? "Chinese" : "Japanese"} · komi ${s.settings.komi}`;
  mv.title = last ? `${colorName(last.color)} ${last.type === "pass" ? "passed" : coordName(last.x, last.y, game.size)}` : "";

  $("scoring").hidden = s.phase !== "scoring";
  if (s.phase === "scoring") renderScoreTable(game.score(new Set(s.dead)));
  $("over").hidden = s.phase !== "over";
  $("rematch").textContent = s.online ? (rematchAsked ? "Asked…" : "Rematch") : "Play again";
  $<HTMLButtonElement>("rematch").disabled = !!s.online && !canRematch();
  $("to-home").textContent = s.online ? "Home" : "New game";
  const net = $("net");
  net.hidden = !s.online || s.phase === "over";
  if (s.online) {
    const [cls, text] = netLabel(netStatus, s.online.oppName);
    net.className = `net ${cls}`;
    net.textContent = text;
  }
  $("controls").hidden = s.phase !== "playing";
  $<HTMLButtonElement>("pass").disabled = !myTurn();
  $<HTMLButtonElement>("undo").disabled = thinking || (s.online ? !canAskUndo() : s.local ? !game.moves.length : !game.moves.some((m) => m.color === humanColor()));

  const hints = $("pad-hints");
  hints.hidden = !usingPad;
  if (usingPad) {
    const ab = getSwapAB() ? ["B", "A"] : ["A", "B"];
    hints.innerHTML = s.phase === "scoring"
      ? `<span><kbd>${ab[0]}</kbd> mark dead</span><span><kbd>X</kbd> accept</span><span><kbd>Y</kbd> resume</span><span><kbd>Start</kbd> menu</span>`
      : s.phase === "over"
        ? `<span><kbd>${ab[0]}</kbd> select</span><span><kbd>Start</kbd> menu</span>`
        : `<span><kbd>${ab[0]}</kbd> place</span><span><kbd>${ab[1]}</kbd> undo</span><span><kbd>X</kbd> pass</span><span><kbd>Start</kbd> menu</span>`;
  }
}

function statusText(): string {
  const s = session!;
  if (s.local) {
    if (s.phase === "over" && s.result) {
      if (s.result.winner === null) return "Draw";
      const w = colorName(s.result.winner);
      return s.result.reason === "resign" ? `${w} wins (${colorName(other(s.result.winner))} resigned)` : `${w} wins by ${Math.abs(s.result.score.margin)}`;
    }
    if (s.phase === "scoring") return "Game over. Mark dead stones, then accept.";
    return `${colorName(game.toMove)} to play`;
  }
  if (s.online) {
    const opp = s.online.oppName;
    if (s.phase === "over" && s.result) {
      const youWon = s.result.winner === humanColor();
      if (s.result.reason === "resign") return youWon ? `You win (${opp} resigned)` : `${opp} wins by resignation`;
      if (s.result.winner === null) return "Draw";
      return `${youWon ? "You win" : `${opp} wins`} by ${Math.abs(s.result.score.margin)}`;
    }
    if (s.phase === "scoring") {
      if (s.online.myAccepted && !s.online.theirAccepted) return `Waiting for ${opp} to accept`;
      if (s.online.theirAccepted && !s.online.myAccepted) return `${opp} accepted. Check the dead stones, then accept`;
      return "Game over. Mark dead stones, then both accept.";
    }
    return game.toMove === humanColor() ? "Your move" : `${opp}'s move`;
  }
  if (s.phase === "over" && s.result) {
    const youWon = s.result.winner === humanColor();
    if (s.result.reason === "resign") return youWon ? "You win (the computer resigned)" : "Computer wins by resignation";
    if (s.result.winner === null) return "Draw";
    return `${youWon ? "You win" : "Computer wins"} by ${Math.abs(s.result.score.margin)}`;
  }
  if (s.phase === "scoring") return "Game over. Mark dead stones, then accept.";
  if (thinking) return "Computer is thinking";
  return game.toMove === humanColor() ? "Your move" : "Computer's move";
}

function renderScoreTable(score: ScoreResult) {
  const d = score.detail;
  const rows: [string, string | number, string | number][] = score.rules === "chinese"
    ? [["Stones", d.blackStones, d.whiteStones], ["Territory", d.blackTerritory, d.whiteTerritory]]
    : [["Territory", d.blackTerritory, d.whiteTerritory], ["Prisoners", d.blackPrisoners, d.whitePrisoners]];
  if (d.handicapBonus) rows.push(["Handicap", "", d.handicapBonus]);
  rows.push(["Komi", "", d.komi]);
  const t = $<HTMLTableElement>("score-table");
  t.replaceChildren();
  const head = t.insertRow();
  for (const h of ["", "Black", "White"]) { const th = document.createElement("th"); th.textContent = h; head.appendChild(th); }
  for (const r of rows) { const tr = t.insertRow(); for (const v of r) tr.insertCell().textContent = String(v); }
  const tot = t.insertRow();
  tot.className = "total";
  for (const v of ["Total", score.black, score.white]) tot.insertCell().textContent = String(v);
}

// ---------- Settings ----------
interface SliderDef { key: keyof SoundSettings; label: string; min: number; max: number; step: number; fmt: (v: number) => string }
const pctOf = (d: number) => (v: number) => `${Math.round((v / d) * 100)}%`;
const pct = (v: number) => `${Math.round(v * 100)}%`;
const SOUND_SLIDERS: SliderDef[] = [
  { key: "volume", label: "Volume", min: 0, max: 2, step: 0.02, fmt: pctOf(DEFAULT_SOUND.volume) },
  { key: "pitch", label: "Pitch", min: 0.6, max: 1.5, step: 0.01, fmt: pctOf(DEFAULT_SOUND.pitch) },
  { key: "mainPitch", label: "Main hit above bounces", min: 1, max: 1.3, step: 0.005, fmt: (v) => `+${Math.round((v - 1) * 100)}%` },
  { key: "softness", label: "Softness", min: 0, max: 1, step: 0.02, fmt: pct },
  { key: "body", label: "Wood body", min: 0, max: 1.2, step: 0.02, fmt: pct },
  { key: "weight", label: "Weight", min: 0, max: 0.4, step: 0.01, fmt: (v) => `${Math.round(v * 250)}%` },
  { key: "length", label: "Length", min: 0.5, max: 1.5, step: 0.02, fmt: pctOf(DEFAULT_SOUND.length) },
  { key: "bounce", label: "Bounce", min: 0, max: 0.5, step: 0.01, fmt: (v) => `${Math.round(v * 200)}%` },
  { key: "bounceSoftness", label: "Bounce softness", min: 0, max: 1, step: 0.02, fmt: pct },
  { key: "smoothness", label: "Smoothness", min: 0, max: 1, step: 0.02, fmt: pct },
  { key: "room", label: "Room echo", min: 0, max: 0.7, step: 0.01, fmt: (v) => `${Math.round((v * 100) / 0.7)}%` },
];

function openSettings() {
  settingsReturn = view === "settings" ? settingsReturn : view;
  show("settings");
}

function renderSettings() {
  renderHistoryStorage();
  renderCyclers();
  const sup = rumbleSupport();
  $("rumble-note").textContent = sup === "controller" ? "Uses the controller's rumble motors."
    : sup === "device" ? "Uses the device's vibration motor. If you feel nothing, check that vibration is on in Android's settings."
    : "This device doesn't let apps use vibration, so rumble won't do anything here.";
  // Engine and networks
  const st = engine.status();
  $("engine-status").textContent = st.message;
  void renderNetworks();
  // Controller
  const aw = $("awake-toggle");
  aw.textContent = "Keep the screen on during games";
  aw.classList.toggle("on", keepAwake);
  ($("touchsizes-row") as HTMLElement).hidden = touchMode === "tap";
  $("touch-note").textContent = touchMode === "confirm"
    ? "The first tap shows the stone; tap it again (or press Place) to play. Slide your finger to aim with the stone shown above it."
    : touchMode === "drag" ? "Touch the board and slide: the stone follows just above your finger. Lift to play."
    : "A tap plays straight away. You can still slide to aim, and lift to play.";
  const co = $("coords-toggle");
  co.textContent = "Show coordinates (A–T, 1–19)";
  co.classList.toggle("on", showCoords);
  const swap = $("swap-ab");
  swap.textContent = "Swap A and B buttons";
  swap.classList.toggle("on", getSwapAB());
  // Styles
  const cur = getStyle();
  const bs = $("board-styles");
  if (!bs.childElementCount) {
    for (const b of BOARD_STYLES) {
      const btn = document.createElement("button");
      btn.className = "swatch";
      btn.dataset.nav = "";
      btn.dataset.style = b.id;
      btn.innerHTML = `<span class="chip" style="background:${b.swatch}"></span>`;
      btn.append(b.label);
      btn.onclick = () => { setStyle({ board: b.id }); renderSettings(); renderBoard(); };
      bs.appendChild(btn);
    }
    const ss = $("stone-styles");
    for (const t of STONE_STYLES) {
      const btn = document.createElement("button");
      btn.className = "swatch";
      btn.dataset.nav = "";
      btn.dataset.style = t.id;
      const prev = getStyle();
      setStyle({ stones: t.id });
      const mini = svg("svg", { viewBox: "-0.55 -0.55 2.1 1.1" });
      stoneDefs(svg("defs", {}, mini));
      drawStone(mini, 0, 0, true);
      drawStone(mini, 1, 0, false, 3);
      for (const g of mini.querySelectorAll("radialGradient")) g.id = `${g.id}-${t.id}`;
      for (const c of mini.querySelectorAll("circle")) {
        const f = c.getAttribute("fill");
        if (f?.startsWith("url(#")) c.setAttribute("fill", f.replace(")", `-${t.id})`));
      }
      setStyle(prev);
      const pair = document.createElement("span");
      pair.className = "pair";
      pair.appendChild(mini);
      btn.append(pair, t.label);
      btn.onclick = () => { setStyle({ stones: t.id }); renderSettings(); renderBoard(); };
      ss.appendChild(btn);
    }
  }
  for (const b of bs.querySelectorAll<HTMLElement>(".swatch")) b.classList.toggle("on", b.dataset.style === cur.board);
  for (const b of $("stone-styles").querySelectorAll<HTMLElement>(".swatch")) b.classList.toggle("on", b.dataset.style === cur.stones);
  // Sound
  const snd = $("sound-toggle");
  snd.textContent = "Stone sound";
  snd.classList.toggle("on", !isMuted());
  renderSliders();
}

function renderSliders() {
  const box = $("sound-sliders");
  const cur = getSoundSettings();
  if (!box.childElementCount) {
    for (const d of SOUND_SLIDERS) {
      const row = document.createElement("label");
      row.className = "slider";
      row.innerHTML = `<span class="name"></span><span class="val"></span><input type="range" data-nav>`;
      row.querySelector(".name")!.textContent = d.label;
      const input = row.querySelector("input")!;
      input.min = String(d.min); input.max = String(d.max); input.step = String(d.step);
      input.dataset.key = d.key;
      input.setAttribute("aria-label", d.label);
      input.addEventListener("input", () => { setSoundSettings({ [d.key]: Number(input.value) } as Partial<SoundSettings>); updateSliderLabels(); });
      input.addEventListener("change", () => playStone());
      box.appendChild(row);
    }
  }
  for (const input of box.querySelectorAll<HTMLInputElement>("input")) input.value = String(cur[input.dataset.key as keyof SoundSettings]);
  updateSliderLabels();
}
function updateSliderLabels() {
  const cur = getSoundSettings();
  for (const row of $("sound-sliders").querySelectorAll<HTMLElement>(".slider")) {
    const input = row.querySelector("input")!;
    const d = SOUND_SLIDERS.find((x) => x.key === input.dataset.key)!;
    const val = row.querySelector(".val")!;
    val.textContent = d.fmt(cur[d.key]);
    val.classList.toggle("changed", Math.abs(cur[d.key] - DEFAULT_SOUND[d.key]) > 1e-9);
  }
}

async function renderNetworks() {
  const box = $("networks");
  const ids: NetworkId[] = ["human", "strong"];
  const states = await Promise.all(ids.map((id) => isDownloaded(id)));
  const focusedId = (document.activeElement as HTMLElement | null)?.dataset?.net;
  box.replaceChildren();
  ids.forEach((id, i) => {
    const n = NETWORKS[id];
    const have = states[i];
    const row = document.createElement("div");
    row.className = "network";
    row.innerHTML = `<span class="n-name"></span><button data-nav></button><span class="n-state"></span><span class="note"></span>`;
    row.querySelector(".n-name")!.textContent = n.name;
    const st = row.querySelector(".n-state")!;
    st.textContent = have ? "Downloaded ✓" : `Not downloaded · ${n.sizeMB} MB`;
    st.classList.toggle("ok", have);
    row.querySelector(".note")!.textContent = n.purpose;
    const btn = row.querySelector("button")!;
    btn.dataset.net = id;
    btn.textContent = have ? "Delete" : "Download";
    btn.onclick = async () => {
      if (have) {
        if (!(await confirmBox(`Delete the ${n.name.toLowerCase()}? You can download it again later.`))) return;
        await deleteNetwork(id);
        await refreshEngineNetworks();
      } else await runDownload(id);
      void renderNetworks();
    };
    box.appendChild(row);
    if (focusedId === id) btn.focus();
  });
  const est = await storageEstimate();
  $("storage").textContent = est ? `Storage used by the app: ${est.usedMB} MB.` : "";
}

let downloadAbort: AbortController | null = null;
async function runDownload(id: NetworkId): Promise<boolean> {
  const n = NETWORKS[id];
  $("dl-title").textContent = `Downloading the ${n.name.toLowerCase()}`;
  $("dl-text").textContent = "Starting…";
  $<HTMLProgressElement>("dl-bar").value = 0;
  openOverlay("download");
  downloadAbort = new AbortController();
  try {
    await downloadNetwork(id, (got, total) => {
      $<HTMLProgressElement>("dl-bar").value = total ? got / total : 0;
      $("dl-text").textContent = `${(got / 1048576).toFixed(0)} of ${(total / 1048576).toFixed(0)} MB. This only happens once; afterwards it works offline.`;
    }, downloadAbort.signal);
    closeOverlay("download");
    toast(`${n.name} downloaded.`);
    await refreshEngineNetworks();
    return true;
  } catch (e) {
    closeOverlay("download");
    if ((e as Error).name !== "AbortError") toast(`Download failed: ${(e as Error).message}. Check the Wi-Fi and try again.`, 6000);
    return false;
  } finally {
    downloadAbort = null;
    if (view === "settings") void renderNetworks();
  }
}
$("dl-cancel").onclick = () => downloadAbort?.abort();

async function askDownloadFor(levelId: string) {
  const level = findLevel(levelId);
  const id: NetworkId = level.profile ? "human" : "strong";
  const n = NETWORKS[id];
  const ok = await confirmBox(`${level.label} needs the ${n.name.toLowerCase()} (${n.sizeMB} MB, downloaded once over Wi-Fi). Download it now?`);
  if (ok && (await runDownload(id))) startGame();
}

// ---------- Engine ----------
async function currentUrls() {
  return {
    small: (await networkUrl("small"))!,
    human: await networkUrl("human"),
    strong: await networkUrl("strong"),
  };
}

async function setupEngine() {
  engine = new SimpleEngine("Starting KataGo…");
  (engine as SimpleEngine).status = () => ({ state: "loading", message: "Starting KataGo…" });
  render();
  try {
    const mod = await import("../ai/katago.js");
    katago = await mod.createKataGoEngine(await currentUrls());
    engine = katago!;
  } catch (e) {
    console.warn("KataGo unavailable:", e);
    engine = new SimpleEngine(`KataGo couldn't start on this device (${(e as Error).message || e}).`);
  }
  render();
}

async function refreshEngineNetworks() {
  if (katago) katago.setUrls(await currentUrls());
  render();
}

// ---------- Game review ----------
interface ReviewState {
  key: string;
  /** Match-history id the review is saved under (null if history isn't available). */
  id: string | null;
  aiColor: Color;
  /** Screen to go back to. */
  from: View;
  settings: GameSettings;
  moves: Move[];
  focus: Color;
  /** How to call the two sides: [the focus player, the other]. */
  names: [string, string];
  /** A two-player game on one device (no puzzles are made from it). */
  local: boolean;
  humanProfile: string | null;
  rankLabel: string;
  turns: (TurnAnalysis | null)[];
  k: number;
  view: Game;
  showPv: boolean;
  showTerr: boolean;
  running: boolean;
  run: number;
}
let review: ReviewState | null = null;

const reviewKey = (s: Session) => JSON.stringify([s.settings, s.moves]);
const pointName = (p: Point, n: number) => (p ? coordName(p[0], p[1], n) : "pass");
const pctStr = (x: number) => (x >= 0.995 ? ">99%" : x < 0.01 ? "<1%" : `${Math.round(x * 100)}%`);

interface ReviewSource { id: string | null; settings: GameSettings; moves: Move[]; aiColor: Color; level: string; opponent?: string; local?: boolean; names?: [string, string] }

/** Review the game that just finished. */
async function openReview() {
  const s = session;
  if (!s || !s.moves.length) return;
  const id = await saveToHistory(s);
  await openReviewFor({ id, settings: s.settings, moves: s.moves.slice(), aiColor: s.aiColor, level: s.level, opponent: s.online?.oppName, local: s.local }, "game");
}

async function openReviewFor(src: ReviewSource, from: View) {
  const key = src.id ?? JSON.stringify([src.settings, src.moves]);
  if (!review || review.key !== key) {
    let turns: (TurnAnalysis | null)[] | null = null;
    if (src.id) turns = await matches.loadReview(src.id).catch(() => null);
    if (!turns) {
      // Progress saved before Match history existed (same game).
      const legacy = store.get<{ key: string; turns: (TurnAnalysis | null)[] }>("pocket.review");
      if (legacy && legacy.key === JSON.stringify([src.settings, src.moves])) turns = legacy.turns;
    }
    if (!turns || turns.length !== src.moves.length + 1) turns = new Array(src.moves.length + 1).fill(null);
    else dropIllegalCandidates(src.settings, src.moves, turns);
    const level = findLevel(src.level);
    // Explain moves in terms of the rank you chose to play against (near your own level).
    const profile = level.profile ?? "rank_5k";
    review = {
      key, id: src.id, aiColor: src.aiColor, from, settings: src.settings, moves: src.moves, focus: other(src.aiColor) as Color,
      names: src.names ?? (src.local ? [colorName(other(src.aiColor)), colorName(src.aiColor)] : ["You", src.opponent ?? "CPU"]),
      local: !!src.local,
      humanProfile: profile, rankLabel: profile.replace("rank_", "").replace("k", " kyu").replace("d", " dan"),
      turns, k: 0, view: new Game(src.settings), showPv: false, showTerr: false, running: false, run: 0,
    };
    review.k = firstMistake() ?? src.moves.length;
  }
  review.from = from;
  const complete = review.turns.every(Boolean);
  if (!complete && engine.kind !== "katago") {
    toast("Game review needs KataGo, which isn't running. See Settings.", 5000);
    if (!review.turns.some(Boolean)) return;
  }
  show("review");
  if (!complete && engine.kind === "katago") void runReview();
}

function firstMistake(): number | null {
  const worst = worstMoves(1)[0];
  return worst ? worst.k : null;
}

/** Resolves when the app is visible again (Android may take the GPU away while it's hidden). */
function whenVisible(): Promise<void> {
  if (!document.hidden) return Promise.resolve();
  return new Promise((resolve) => {
    const on = () => { if (!document.hidden) { document.removeEventListener("visibilitychange", on); resolve(); } };
    document.addEventListener("visibilitychange", on);
  });
}

function reviewAccuracy(r: ReviewState) {
  return { you: accuracyFor(r.moves, r.turns, r.focus), cpu: accuracyFor(r.moves, r.turns, r.aiColor) };
}

function saveReviewProgress(r: ReviewState) {
  if (!r.id) return;
  const complete = r.turns.every(Boolean);
  const a = complete ? reviewAccuracy(r) : null;
  const acc = a && a.you && a.cpu ? { you: a.you.accuracy, cpu: a.cpu.accuracy } : null;
  const id = r.id;
  void matches.saveReview(id, r.turns, acc)
    .then(() => complete && !r.local ? makePuzzlesFor(id, r.settings, r.moves, r.turns, r.focus) : undefined)
    .catch((e) => console.warn("Couldn't save review:", e));
}

async function runReview() {
  const r = review;
  if (!r || r.running) return;
  const todo = r.turns.map((t, i) => (t ? -1 : i)).filter((i) => i >= 0);
  if (!todo.length) return;
  r.running = true;
  const run = ++r.run;
  let lighter = false;
  renderReview();
  try {
    let sinceSave = 0;
    for (const i of todo) {
      await whenVisible();
      if (review !== r || r.run !== run) return;
      // The human-style network only matters where it's your move next (it explains
      // how findable the better move was), so skip it elsewhere: half the work.
      const yourMoveNext = r.moves[i]?.color === r.focus;
      r.turns[i] = await engine.analyze(new Game(r.settings, r.moves.slice(0, i)), yourMoveNext ? r.humanProfile : null);
      if (++sinceSave >= 5) { saveReviewProgress(r); sinceSave = 0; }
      if (view === "review") renderReview();
    }
    saveReviewProgress(r);
    if (view === "review") {
      toast("Review finished.");
      // Jump to the biggest mistake once everything is in.
      const m = firstMistake();
      if (m !== null && r.k === r.moves.length) { r.k = m; renderReview(); }
    }
  } catch (e) {
    saveReviewProgress(r);
    if (review === r && r.run === run && engine.useLightReview?.()) {
      // Full strength stalled even after a restart: finish with the small network.
      toast("Full-strength review kept stalling, so it's finishing with the lighter network.", 6000);
      lighter = true;
    } else {
      const done = r.turns.filter(Boolean).length;
      toast(`Review paused at ${done}/${r.turns.length} (${(e as Error).message}). Open the review again to continue from there.`, 8000);
    }
  } finally {
    if (r.run === run) r.running = false;
    if (view === "review") renderReview();
  }
  if (lighter) void runReview();
}

function closeReview() {
  const from = review?.from ?? "game";
  if (review) { review.run++; review.running = false; }
  if (from === "history") return openHistory();
  show(session ? "game" : "home");
}

function moveReviewAt(k: number): MoveReview | null {
  const r = review!;
  return r.turns[k - 1] && r.turns[k] ? reviewMove(r.moves, r.turns as TurnAnalysis[], k) : null;
}

function worstMoves(n: number): MoveReview[] {
  const r = review;
  if (!r) return [];
  const out: MoveReview[] = [];
  for (let k = 1; k <= r.moves.length; k++) {
    const m = moveReviewAt(k);
    if (m && m.color === r.focus && m.loss >= 2 && m.verdict !== "best") out.push(m);
  }
  return out.sort((a, b) => b.loss - a.loss).slice(0, n);
}

function gotoMove(k: number) {
  const r = review;
  if (!r) return;
  r.k = Math.max(0, Math.min(r.moves.length, k));
  r.showPv = false;
  renderReview();
}

/** Jump to the previous/next of your mistakes (by move order). */
function jumpMistake(dir: 1 | -1) {
  const r = review!;
  const ks = worstMoves(50).map((m) => m.k).sort((a, b) => a - b);
  const next = dir > 0 ? ks.find((k) => k > r.k) : [...ks].reverse().find((k) => k < r.k);
  if (next !== undefined) gotoMove(next);
  else toast(dir > 0 ? "No more mistakes after this move." : "No mistakes before this move.");
}

function drawReviewOverlay(root: Element, bg: Game) {
  const r = review!;
  const n = bg.size;
  const turnIdx = r.showPv ? Math.max(0, r.k - 1) : r.k;
  if (r.showTerr) {
    const own = r.turns[turnIdx]?.ownership;
    if (own) for (let p = 0; p < n * n; p++) {
      const v = own[p];
      const stone = bg.board[p];
      if (Math.abs(v) < 0.2) continue;
      if (stone !== EMPTY && Math.sign(v) === (stone === BLACK ? 1 : -1)) continue;
      const [x, y] = bg.xy(p);
      const sz = 0.14 + 0.22 * Math.min(1, Math.abs(v));
      svg("rect", { x: x - sz / 2, y: y - sz / 2, width: sz, height: sz, class: v > 0 ? "b-terr-black" : "b-terr-white", opacity: 0.8 }, root);
    }
  }
  const mr = r.k > 0 ? moveReviewAt(r.k) : null;
  if (r.showPv) {
    const best = r.k > 0 ? mr?.best : r.turns[0]?.candidates[0];
    if (!best) return;
    let color: Color = r.k > 0 ? r.moves[r.k - 1].color : bg.toMove;
    best.pv.forEach((pt, i) => {
      if (pt && bg.at(pt[0], pt[1]) === EMPTY) {
        svg("circle", { cx: pt[0], cy: pt[1], r: 0.45, fill: color === BLACK ? "#111" : "#f5f5f5", stroke: "#666", "stroke-width": 0.02, opacity: 0.85 }, root);
        svg("text", { x: pt[0], y: pt[1] + LABEL_DY, class: "o-pv-num", fill: color === BLACK ? "#fff" : "#111" }, root).textContent = String(i + 1);
      }
      color = other(color);
    });
    return;
  }
  if (!mr || mr.verdict === "best") return;
  for (const [c, label, cls] of [[mr.best, "A", "a"], [mr.easier, "B", "b"]] as [Candidate | null, string, string][]) {
    if (!c || !c.move || bg.at(c.move[0], c.move[1]) !== EMPTY) continue;
    const [x, y] = c.move;
    svg("circle", { cx: x, cy: y, r: 0.36, class: `o-suggest o-suggest-${cls}` }, root);
    svg("text", { x, y: y + LABEL_DY, class: "o-label", fill: cls === "a" ? "#5b9be0" : "#3fb37a" }, root).textContent = label;
  }
}

function renderReview() {
  const r = review;
  if (!r || view !== "review") return;
  r.view = new Game(r.settings, r.moves.slice(0, r.showPv ? Math.max(0, r.k - 1) : r.k));
  renderBoard();
  const n = r.settings.size;
  const done = r.turns.filter(Boolean).length;
  const total = r.turns.length;
  $("rv-progress").hidden = done === total;
  $<HTMLProgressElement>("rv-bar").value = done / total;
  $("rv-progress-text").textContent = `Analyzing ${done}/${total}`;

  // Who's ahead after this move.
  const cur = r.turns[r.showPv ? Math.max(0, r.k - 1) : r.k];
  $("ahead-black").style.width = cur ? `${Math.round(cur.winrate * 1000) / 10}%` : "50%";
  if (!cur) $("ahead-label").textContent = "Analyzing this move…";
  else {
    const lead = cur.scoreLead;
    const yourLead = r.focus === BLACK ? lead : -lead;
    const yourWin = r.focus === BLACK ? cur.winrate : 1 - cur.winrate;
    $("ahead-label").textContent = Math.abs(lead) < 1 ? `About even · ${r.local ? `${r.names[0]} wins` : "you win"} ${pctStr(yourWin)}`
      : yourLead > 0 ? `${r.local ? `${r.names[0]} is` : "You're"} ahead by ${Math.abs(lead)} · win ${pctStr(yourWin)}` : `${r.names[1]} ahead by ${Math.abs(lead)} · ${r.local ? `${r.names[0]} wins` : "you win"} ${pctStr(yourWin)}`;
  }
  renderReviewGraph(r);

  // Accuracy for the whole game (or so far).
  const acc = reviewAccuracy(r);
  const accEl = $("rv-acc");
  accEl.hidden = !acc.you;
  if (acc.you) {
    accEl.innerHTML = `<span class="acc-label">Accuracy${done === total ? "" : " so far"}</span>`
      + `<span class="acc you"><b>${acc.you.accuracy}%</b> ${escapeHtml(r.names[0])}</span>`
      + (acc.cpu ? `<span class="acc cpu"><b>${acc.cpu.accuracy}%</b> ${escapeHtml(r.names[1])}</span>` : "");
    accEl.title = `Average points lost per move: ${r.names[0]} ${acc.you.avgLoss}${acc.cpu ? `, ${r.names[1]} ${acc.cpu.avgLoss}` : ""}`;
  }

  // This move
  const box = $("rv-move");
  box.replaceChildren();
  const para = (html: string) => { const p = document.createElement("p"); p.innerHTML = html; box.appendChild(p); };
  if (r.k === 0) {
    para(`<span class="rv-title">Start · ${r.moves.length} moves</span>`);
    if (acc.you) {
      const c = acc.you.counts;
      para(`${r.local ? `${r.names[0]}'s` : "Your"} moves: ${c.best + c.good} good, ${c.inaccuracy} inaccurac${c.inaccuracy === 1 ? "y" : "ies"}, ${c.mistake} mistake${c.mistake === 1 ? "" : "s"}, ${c.blunder} blunder${c.blunder === 1 ? "" : "s"}. On average you lost ${acc.you.avgLoss} points per move.`);
    }
    para(usingPad ? "◀ ▶ step through moves. L1/R1 jump between your mistakes." : "Step through with the arrows, or tap the graph.");
  } else {
    const m = r.moves[r.k - 1];
    const who = escapeHtml(m.color === r.focus ? r.names[0] : r.names[1]);
    const where = m.type === "pass" ? "pass" : coordName(m.x, m.y, n);
    const mr = moveReviewAt(r.k);
    if (!mr) para(`<span class="rv-title">Move ${r.k} · ${who} ${where}</span><span class="note">Analyzing…</span>`);
    else {
      para(`<span class="rv-title">Move ${r.k} · ${who} ${where} <span class="pill ${mr.verdict}">${VERDICT_LABEL[mr.verdict]}</span></span>`);
      const lines: string[] = [];
      if (mr.verdict === "best") lines.push("KataGo's top choice.");
      else if (mr.verdict === "good") lines.push(mr.loss > 0 ? `Lost at most ${mr.loss} points.` : "No points lost.");
      else lines.push(`Lost about <b>${mr.loss} points</b>.`);
      if (mr.best && mr.verdict !== "best") {
        const bn = pointName(mr.best.move, n);
        lines.push(`Better: <span class="mk a">A</span> <b>${bn}</b>${mr.best.humanPrior !== null && m.color === r.focus ? ` (found by ${pctStr(mr.best.humanPrior)} of ${r.rankLabel} players)` : ""}.`);
      }
      if (mr.easier && m.color === r.focus) lines.push(`<span class="mk b">B</span> <b>${pointName(mr.easier.move, n)}</b> is nearly as good and easier to spot.`);
      para(lines.join(" "));
    }
  }

  // Your biggest mistakes (only once analyzed)
  const ml = $("rv-mistakes");
  ml.replaceChildren();
  const worst = worstMoves(3);
  if (!worst.length) {
    const s = document.createElement("span");
    s.className = "none";
    s.textContent = done === total ? "No big mistakes. Nice game!" : "";
    ml.appendChild(s);
  }
  for (const m of worst.sort((a, b) => a.k - b.k)) {
    const b = document.createElement("button");
    b.dataset.nav = "";
    if (m.k === r.k) b.classList.add("current");
    b.innerHTML = `<span class="pill ${m.verdict}">−${m.loss}</span> Move ${m.k}`;
    b.onclick = () => gotoMove(m.k);
    ml.appendChild(b);
  }

  $("rv-pv").textContent = r.showPv ? "Hide idea" : "Idea";
  $("rv-terr").textContent = r.showTerr ? "Hide territory" : "Territory";
  $<HTMLButtonElement>("rv-prev").disabled = r.k === 0;
  $<HTMLButtonElement>("rv-next").disabled = r.k === r.moves.length;
  const hints = $("rv-hints");
  hints.hidden = !usingPad;
  if (usingPad) {
    const ab = getSwapAB() ? ["B", "A"] : ["A", "B"];
    hints.innerHTML = `<span><kbd>◀ ▶</kbd> moves</span><span><kbd>L1</kbd><kbd>R1</kbd> mistakes</span><span><kbd>${ab[0]}</kbd> idea</span><span><kbd>Y</kbd> territory</span><span><kbd>X</kbd> numbers</span><span><kbd>${ab[1]}</kbd> done</span>`;
  }
}

function renderReviewGraph(r: ReviewState) {
  const W = 300, H = 70, padX = 4, padY = 6;
  const N = Math.max(1, r.turns.length - 1);
  const known = r.turns.map((t, i) => [i, t] as const).filter(([, t]) => t) as [number, TurnAnalysis][];
  const maxAbs = Math.max(10, Math.min(60, Math.ceil(Math.max(0, ...known.map(([, t]) => Math.abs(t.scoreLead))) / 5) * 5));
  const X = (i: number) => padX + (i / N) * (W - 2 * padX);
  // Your lead goes up, regardless of colour.
  const sign = r.focus === BLACK ? 1 : -1;
  const Y = (v: number) => H / 2 - (Math.max(-maxAbs, Math.min(maxAbs, v * sign)) / maxAbs) * (H / 2 - padY);
  const root = svg("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none" });
  if (known.length > 1) {
    const pts = known.map(([i, t]) => `${X(i).toFixed(1)},${Y(t.scoreLead).toFixed(1)}`);
    const defs = svg("defs", {}, root);
    const top = svg("clipPath", { id: "rg-top" }, defs);
    svg("rect", { x: 0, y: 0, width: W, height: H / 2 }, top);
    const bot = svg("clipPath", { id: "rg-bot" }, defs);
    svg("rect", { x: 0, y: H / 2, width: W, height: H / 2 }, bot);
    const poly = `${X(known[0][0])},${H / 2} ${pts.join(" ")} ${X(known[known.length - 1][0])},${H / 2}`;
    svg("polygon", { points: poly, class: "g-area-b", "clip-path": "url(#rg-top)" }, root);
    svg("polygon", { points: poly, class: "g-area-w", "clip-path": "url(#rg-bot)" }, root);
    svg("polyline", { points: pts.join(" "), class: "g-line" }, root);
  }
  svg("line", { x1: 0, y1: H / 2, x2: W, y2: H / 2, class: "g-zero" }, root);
  for (const m of worstMoves(50)) {
    if (m.verdict !== "mistake" && m.verdict !== "blunder") continue;
    svg("circle", { cx: X(m.k), cy: Y(r.turns[m.k]!.scoreLead), r: 3, class: m.verdict === "blunder" ? "g-dot-blunder" : "g-dot-mistake" }, root);
  }
  svg("line", { x1: X(r.k), y1: 0, x2: X(r.k), y2: H, class: "g-now" }, root);
  root.addEventListener("click", (e) => {
    const box = (root as SVGSVGElement).getBoundingClientRect();
    const fx = (((e as MouseEvent).clientX - box.left) / box.width) * W;
    gotoMove(Math.round(((fx - padX) / (W - 2 * padX)) * N));
  });
  $("rv-graph").replaceChildren(root);
}

$("review-btn").onclick = openReview;
$("rv-prev").onclick = () => review && gotoMove(review.k - 1);
$("rv-next").onclick = () => review && gotoMove(review.k + 1);
$("rv-pv").onclick = () => { if (review) { review.showPv = !review.showPv; renderReview(); } };
$("rv-terr").onclick = () => { if (review) { review.showTerr = !review.showTerr; renderReview(); } };
$("rv-nums").onclick = () => { cycleMoveNums(); toast(`Move numbers: ${MOVENUM_LABEL[moveNums]}`, 1500); if (view === "review") renderReview(); };
$("rv-close").onclick = closeReview;

// ---------- Controller / keyboard navigation ----------
function setPadMode(on: boolean) {
  if (usingPad === on) return;
  usingPad = on;
  document.body.classList.toggle("pad", on);
  render();
}

function activeRoot(): HTMLElement {
  const o = topOverlay();
  return o ? $(o) : $(view);
}

function navItems(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>("[data-nav]")].filter((el) =>
    el.offsetParent !== null && !(el as HTMLButtonElement).disabled);
}

function focusFirst(root: HTMLElement, prefer?: string) {
  const el = (prefer && root.querySelector<HTMLElement>(prefer)) || navItems(root)[0];
  el?.focus({ preventScroll: false });
  el?.scrollIntoView({ block: "nearest" });
}

/** Move focus to the nearest element in a direction (spatial navigation). */
function moveFocus(dir: "up" | "down" | "left" | "right") {
  const items = navItems(activeRoot());
  if (!items.length) return;
  const cur = document.activeElement as HTMLElement;
  if (!items.includes(cur)) return focusFirst(activeRoot());
  const a = cur.getBoundingClientRect();
  const ax = a.left + a.width / 2, ay = a.top + a.height / 2;
  let best: HTMLElement | null = null, bestScore = Infinity;
  for (const el of items) {
    if (el === cur) continue;
    const b = el.getBoundingClientRect();
    const bx = b.left + b.width / 2, by = b.top + b.height / 2;
    const dx = bx - ax, dy = by - ay;
    const along = dir === "left" ? -dx : dir === "right" ? dx : dir === "up" ? -dy : dy;
    if (along <= 2) continue;
    // Sideways distance: the gap between the two boxes (0 when they overlap), so a
    // wide button directly below beats a narrower one that happens to be centred.
    const across = dir === "left" || dir === "right"
      ? Math.max(0, b.top - a.bottom, a.top - b.bottom)
      : Math.max(0, b.left - a.right, a.left - b.right);
    const centre = dir === "left" || dir === "right" ? Math.abs(dy) : Math.abs(dx);
    const score = along + across * 2.5 + centre * 0.1;
    if (score < bestScore) { bestScore = score; best = el; }
  }
  if (best) { best.focus({ preventScroll: true }); best.scrollIntoView({ block: "nearest" }); }
}

function onPad(b: PadButton, repeat: boolean) {
  if (!usingPad) {
    setPadMode(true);
    // Coming from touch: give menus a focused item so the first press does something visible.
    if ((topOverlay() || (view !== "game" && view !== "review")) && !navItems(activeRoot()).includes(document.activeElement as HTMLElement)) {
      focusFirst(activeRoot());
      if (b === "up" || b === "down" || b === "left" || b === "right") return;
    }
  }
  unlockAudio();
  const overlay = topOverlay();
  const el = document.activeElement as HTMLElement | null;

  // Review: step through moves, jump between mistakes.
  if (!overlay && view === "review" && review) {
    if (b === "left") return gotoMove(review.k - 1);
    if (b === "right") return gotoMove(review.k + 1);
    if (b === "up") return gotoMove(review.k - 10);
    if (b === "down") return gotoMove(review.k + 10);
    if (b === "l1" || b === "l2") return jumpMistake(-1);
    if (b === "r1" || b === "r2") return jumpMistake(1);
    if (b === "a") return $("rv-pv").click();
    if (b === "y") return $("rv-terr").click();
    if (b === "x") return $("rv-nums").click();
    if (b === "b" || b === "start") return closeReview();
    return;
  }

  // Puzzles and lessons: while a move is expected, the D-pad moves the board cursor.
  if (!overlay && (view === "puzzles" || view === "lessons") && practice?.active) {
    const n = practice.game.size;
    const [x, y] = cursor;
    if (b === "up") cursor = [x, Math.max(0, y - 1)];
    else if (b === "down") cursor = [x, Math.min(n - 1, y + 1)];
    else if (b === "left") cursor = [Math.max(0, x - 1), y];
    else if (b === "right") cursor = [Math.min(n - 1, x + 1), y];
    else if (b === "a") return practice.onPoint(x, y);
    else if (b === "b") return goBack();
    else if (b === "x") return practice.onX?.();
    if (b === "up" || b === "down" || b === "left" || b === "right") renderBoard();
    return;
  }

  // In a game with no menu open, the D-pad moves the board cursor.
  if (!overlay && view === "game" && session && (session.phase === "playing" || session.phase === "scoring")) {
    const n = game.size;
    const [x, y] = cursor;
    if (b === "up") cursor = [x, Math.max(0, y - 1)];
    else if (b === "down") cursor = [x, Math.min(n - 1, y + 1)];
    else if (b === "left") cursor = [Math.max(0, x - 1), y];
    else if (b === "right") cursor = [Math.min(n - 1, x + 1), y];
    else if (b === "a") onPoint(x, y);
    else if (b === "b" && session.phase === "playing") doUndo();
    else if (b === "x") session.phase === "scoring" ? acceptScore() : doPass();
    else if (b === "y" && session.phase === "scoring") resumePlay();
    else if (b === "start") openMenu();
    if (b === "up" || b === "down" || b === "left" || b === "right") renderBoard();
    return;
  }

  // Menus and screens: D-pad moves focus, A presses, B goes back.
  if (b === "up" || b === "down") return moveFocus(b);
  if (b === "left" || b === "right") {
    const dir = b === "left" ? -1 : 1;
    if (el?.classList.contains("cycler")) return cycle(el.dataset.key!, dir as 1 | -1);
    if (el instanceof HTMLInputElement && el.type === "range") {
      dir > 0 ? el.stepUp() : el.stepDown();
      el.dispatchEvent(new Event("input", { bubbles: true }));
      if (!repeat) el.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
    return moveFocus(b);
  }
  if (b === "a") {
    if (el?.classList.contains("cycler")) return cycle(el.dataset.key!, 1);
    if (el instanceof HTMLInputElement && el.type === "range") return playStone();
    if (el && navItems(activeRoot()).includes(el)) el.click();
    else focusFirst(activeRoot());
    return;
  }
  if (b === "b") return goBack();
  if (b === "start") {
    if (overlay === "menu") return closeMenu();
    if (view === "game") return openMenu();
    if (view === "home") return $("start").click();
  }
  if (b === "select" && view !== "settings") return openSettings();
}

function goBack() {
  const o = topOverlay();
  if (o === "menu") return closeMenu();
  if (o === "confirm") return $("confirm-no").click();
  if (o === "download") return downloadAbort?.abort();
  if (view === "settings") return closeSettings();
  if (view === "review") return closeReview();
  if (view === "history") return show("home");
  if (view === "puzzles") return puzzlesBack();
  if (view === "lessons") return lessonsBack();
  if (view === "friend") return friendBack();
  if (view === "profile") return profileBack();
  if (view === "game" && session?.phase === "over") { if (session.online) leaveOnline(); return show("home"); }
}

function openMenu() {
  if (view !== "game" || !session) return;
  $<HTMLButtonElement>("m-pass").disabled = !myTurn();
  $<HTMLButtonElement>("m-undo").disabled = thinking || (session.online ? !canAskUndo() : session.local ? !game.moves.length : !game.moves.some((m) => m.color === humanColor()));
  $("m-new").textContent = session.online ? "Leave game" : "New game";
  $<HTMLButtonElement>("m-resign").disabled = session.phase === "over";
  openOverlay("menu");
  focusFirst($("menu"), "#m-resume");
}
function closeMenu() { closeOverlay("menu"); renderBoard(); }
function closeSettings() { show(settingsReturn === "settings" ? "home" : settingsReturn); }

// Android's back gesture/button: close menus instead of leaving the app.
history.pushState({ pocket: true }, "");
window.addEventListener("popstate", () => {
  history.pushState({ pocket: true }, "");
  if (padBackJustPressed()) return; // the controller's B already handled this
  if (topOverlay() || view === "settings" || view === "review" || view === "history" || view === "puzzles" || view === "lessons" || view === "friend" || view === "profile" || (view === "game" && session?.phase === "over")) goBack();
  else if (view === "game") openMenu();
});

// ---------- Wiring ----------
$("continue").onclick = continueGame;
$("start").onclick = () => startGame();
$("open-settings").onclick = openSettings;
$("open-history").onclick = () => openHistory();
$("open-puzzles").onclick = () => void openPuzzles();
$("open-lessons").onclick = () => openLessons();
$("open-friend").onclick = () => openFriend();
$("prof-chip").onclick = () => void openProfile();
$("pf-back").onclick = () => profileBack();
$("pf-edit").onclick = () => { profMode = "edit"; draft = { ...profiles.activeProfile() }; renderProfile(); };
$("pf-switch").onclick = () => { profMode = "switch"; renderProfile(); };
$("pf-backup").onclick = () => void backupProfile();
$("pf-restore").onclick = () => $<HTMLInputElement>("pf-file").click();
$<HTMLInputElement>("pf-file").addEventListener("change", (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  (e.target as HTMLInputElement).value = "";
  if (f) void restoreProfile(f);
});
$("pf-save").onclick = () => saveDraft();
$("pf-delete").onclick = () => void deleteThisProfile();
$("pf-new").onclick = () => { profMode = "new"; draft = { id: "", name: "", icon: profiles.ICONS[(profiles.listProfiles().length) % profiles.ICONS.length], color: profiles.COLORS[(profiles.listProfiles().length * 3) % profiles.COLORS.length], created: 0 }; renderProfile(); };
$("fr-back").onclick = () => friendBack();
$("fr-host").onclick = () => hostGame();
$("fr-join").onclick = () => { friendMode = "joining"; joinError = ""; renderFriend(); if (usingPad) focusFirst($("friend"), "#fr-keys button"); };
$("fr-cancel").onclick = () => friendBack();
$("fr-share").onclick = () => void shareCode();
$("fr-join-go").onclick = () => joinGame();
$<HTMLInputElement>("fr-code-input").addEventListener("input", (e) => {
  const el = e.target as HTMLInputElement;
  joinCode = cleanCode(el.value).slice(0, 5);
  joinError = "";
  renderFriend();
});
$<HTMLInputElement>("fr-code-input").addEventListener("keydown", (e) => { if (e.key === "Enter") joinGame(); });
$<HTMLInputElement>("fr-name").addEventListener("change", (e) => {
  myName = cleanName((e.target as HTMLInputElement).value) || myName;
  profiles.updateProfile({ name: myName });
  renderProfileChip();
  renderFriend();
});
$("pz-back").onclick = () => puzzlesBack();
$("ls-back").onclick = () => lessonsBack();
$("pz-start").onclick = () => startPuzzles(pz.due);
$("pz-early").onclick = () => startPuzzles(pz.upcoming);
$("pz-retry").onclick = () => {
  pz.state = "solving"; pz.myMove = null; pz.result = null;
  if (practice) practice.active = true;
  renderPuzzles();
};
$("pz-show").onclick = () => revealPuzzle();
$("pz-pv").onclick = () => { pz.showPv = !pz.showPv; renderPuzzles(); };
$("pz-next").onclick = () => { pz.index++; loadPuzzle(); };
$("ls-next").onclick = () => lessonNext();
$("ls-retry").onclick = () => loadStep();
$("rumble-test").onclick = () => rumble("test");
$("history-back").onclick = () => show("home");
$("hist-import").onclick = () => $<HTMLInputElement>("sgf-file").click();
$<HTMLInputElement>("sgf-file").addEventListener("change", (e) => {
  const files = [...((e.target as HTMLInputElement).files ?? [])];
  (e.target as HTMLInputElement).value = "";
  if (files.length) void importSgfFiles(files);
});
$("hist-clear").onclick = async () => {
  if (!(await confirmBox("Delete every saved game and review? Puzzles made from them are deleted too."))) return;
  await matches.deleteAll().catch(() => undefined);
  if (session) session.historyId = undefined;
  renderHistoryStorage();
};
$("settings-back").onclick = closeSettings;
$("pass").onclick = doPass;
$("undo").onclick = doUndo;
$("menu-btn").onclick = openMenu;
$("accept").onclick = acceptScore;
$("resume").onclick = () => resumePlay();
$("rematch").onclick = () => {
  if (session?.online) return askRematch();
  // Same kind of game again (computer level or two players).
  if (session?.local) prefs.level = LOCAL;
  startGame();
};
$("to-home").onclick = () => { if (session?.online) leaveOnline(); show("home"); };
$("m-resume").onclick = closeMenu;
$("m-pass").onclick = () => { closeMenu(); doPass(); };
$("m-undo").onclick = () => { closeMenu(); doUndo(); };
$("m-resign").onclick = () => { closeMenu(); void doResign(); };
$("m-new").onclick = async () => {
  closeMenu();
  if (session?.online && session.phase !== "over") {
    if (!(await confirmBox(`Leave this game? ${session.online.oppName} can wait for you: come back with Continue on the home screen.`))) return;
    link?.close();
    link = null;
    return show("home");
  }
  if (session && session.phase !== "over" && session.moves.length && !(await confirmBox("Leave this game? It will be lost."))) return;
  aiRequest++;
  thinking = false;
  session = null;
  saveSession();
  game = new Game({ size: prefs.size as 9 | 13 | 19 });
  show("home");
};
$("m-settings").onclick = () => { closeMenu(); openSettings(); };
$("swap-ab").onclick = () => { setSwapAB(!getSwapAB()); renderSettings(); };
$("awake-toggle").onclick = () => { keepAwake = !keepAwake; store.set("pocket.awake", keepAwake); renderSettings(); updateWakeLock(); };
$("coords-toggle").onclick = () => { showCoords = !showCoords; store.set("pocket.coords", showCoords); renderSettings(); renderBoard(); };
$("sound-toggle").onclick = () => { setMuted(!isMuted()); renderSettings(); if (!isMuted()) playStone(); };
$("snd-test").onclick = () => { unlockAudio(); playStone(); setTimeout(() => playStone(2), 700); };
$("snd-reset").onclick = () => { resetSoundSettings(); renderSliders(); playStone(); };
for (const el of document.querySelectorAll<HTMLElement>(".cycler")) {
  el.addEventListener("click", () => cycle(el.dataset.key!, 1));
}
document.addEventListener("pointerdown", (e) => { if ((e as PointerEvent).pointerType !== "mouse" || e.isTrusted) setPadMode(false); unlockAudio(); });

startInput(onPad, (name) => { if (name) toast("Controller connected"); });

// ---------- Boot ----------
applyStyle();
if (session && session.phase !== "over" && session.moves.length) game = new Game({ size: session.settings.size });
else game = new Game({ size: prefs.size as 9 | 13 | 19 });
show("home");
void setupEngine();

// ---------- Match history ----------
let historyPreview: Game | null = null;

const fmtDate = (t: number) => new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", year: new Date(t).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
const levelName = (id: string) => { const l = findLevel(id); return l.profile ? l.id.replace("k", " kyu").replace("d", " dan") : "Full strength"; };
function fmtBytes(b: number) { return b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`; }

function historyResult(g: HistoryGame): { text: string; won: boolean | null } {
  const you = other(g.aiColor);
  if (g.winner === null) return { text: "Draw", won: null };
  const won = g.winner === you;
  if (g.imported) return { text: g.resultText ? `Result ${g.resultText}` : "Loaded game", won: null };
  if (g.local) {
    if (g.winner === null) return { text: "Draw", won: null };
    const w = colorName(g.winner);
    return { text: g.reason === "resign" ? `${w} won · resignation` : `${w} won by ${g.margin}`, won: null };
  }
  if (g.reason === "resign") return { text: won ? `Won · ${g.opponent ? "they" : "CPU"} resigned` : "Lost · resigned", won };
  return { text: `${won ? "Won" : "Lost"} by ${g.margin}`, won };
}

async function openHistory() {
  show("history");
  const list = $("hist-list");
  list.replaceChildren();
  let games: HistoryGame[] = [];
  try { games = await matches.listGames(); }
  catch { list.innerHTML = `<p class="note">Match history isn't available in this browser.</p>`; return; }
  if (view !== "history") return;
  $("hist-empty").hidden = games.length > 0;
  historyPreview = null;
  for (const g of games) {
    const row = document.createElement("div");
    row.className = "hist-row";
    const b = document.createElement("button");
    b.className = "hist-item";
    b.dataset.nav = "";
    const r = historyResult(g);
    const n = g.settings.size;
    const acc = g.accuracy ? `${g.accuracy.you}% accuracy`
      : g.reviewed ? `Review ${Math.round((g.reviewed / (g.moveCount + 1)) * 100)}% done` : "Not reviewed";
    b.innerHTML = `<span class="h-top"><span class="h-res ${r.won === null ? "" : r.won ? "won" : "lost"}">${r.text}</span><span class="h-date">${fmtDate(g.date)}</span></span>`
      + `<span class="h-sub">${n}×${n} · ${g.imported ? `${escapeHtml(g.blackName || "Black")} vs ${escapeHtml(g.whiteName || "White")}` : g.local ? "two players" : `vs ${g.opponent ? escapeHtml(g.opponent) : levelName(g.level)}`} · ${g.moveCount} moves · ${acc}</span>`;
    const src = (): ReviewSource => ({
      id: g.id, settings: g.settings, moves: matches.decodeMoves(g.moves), aiColor: g.aiColor, level: g.level, opponent: g.opponent,
      local: g.local || g.imported,
      names: g.imported ? [g.blackName || "Black", g.whiteName || "White"] : undefined,
    });
    b.onclick = () => void openReviewFor(src(), "history");
    const preview = () => { try { historyPreview = new Game(g.settings, src().moves); renderBoard(); } catch { /* ignore */ } };
    b.addEventListener("focus", preview);
    b.addEventListener("pointerenter", preview);
    const del = document.createElement("button");
    del.className = "hist-del";
    del.dataset.nav = "";
    del.setAttribute("aria-label", "Delete this game");
    del.textContent = "\u2715";
    del.onclick = async () => {
      if (!(await confirmBox(`Delete this game from ${fmtDate(g.date)}?`))) return;
      await matches.deleteGame(g.id).catch(() => undefined);
      if (session?.historyId === g.id) session.historyId = undefined;
      if (review?.id === g.id) review = null;
      const next = (row.nextElementSibling || row.previousElementSibling)?.querySelector<HTMLElement>(".hist-item");
      row.remove();
      $("hist-empty").hidden = !!list.childElementCount;
      if (next) next.focus(); else focusFirst($("history"));
      renderHistoryStorage();
    };
    const exp = document.createElement("button");
    exp.className = "hist-del";
    exp.dataset.nav = "";
    exp.textContent = "SGF";
    exp.title = "Save as an SGF file";
    exp.onclick = () => void exportSgf(g);
    row.append(b, exp, del);
    list.appendChild(row);
  }
  if (games[0]) { historyPreview = new Game(games[0].settings, matches.decodeMoves(games[0].moves)); renderBoard(); }
  renderHistoryStorage();
  if (usingPad) focusFirst($("history"));
}

async function renderHistoryStorage() {
  let games: HistoryGame[] = [];
  try { games = await matches.listGames(); } catch { /* unavailable */ }
  const bytes = games.reduce((n, g) => n + g.bytes, 0);
  const text = games.length
    ? `${games.length} game${games.length === 1 ? "" : "s"} saved, using about ${fmtBytes(bytes)}. Keeps the ${keepGames} newest.`
    : `No games saved yet. Keeps the ${keepGames} newest.`;
  $("hist-storage").textContent = text;
  $("hist-storage-settings").textContent = games.length
    ? `${games.length} game${games.length === 1 ? "" : "s"} saved, using about ${fmtBytes(bytes)}. A reviewed 19×19 game takes about 150 KB; one without a review about 1 KB.`
    : "No games saved yet. A reviewed 19×19 game takes about 150 KB; one without a review about 1 KB.";
}

// ---------- Puzzles and lessons: shared board ----------
interface Practice {
  game: Game;
  color: Color;
  /** True while a move on the board is expected. */
  active: boolean;
  onPoint: (x: number, y: number) => void;
  onX?: () => void;
  overlay?: (root: Element, g: Game) => void;
}
let practice: Practice | null = null;

function centerCursor(n: number) { cursor = [Math.floor(n / 2), Math.floor(n / 2)]; }
function padHint(id: string, text: string) { $(id).textContent = usingPad ? text : ""; }

// ---------- Puzzles ----------
type PzState = "summary" | "solving" | "checking" | "right" | "wrong" | "shown";
const pz = {
  state: "summary" as PzState,
  all: [] as Puzzle[],
  due: [] as Puzzle[],
  upcoming: [] as Puzzle[],
  queue: [] as Puzzle[],
  index: 0,
  firstTry: true,
  firstTryRight: 0,
  finished: false,
  making: 0,
  myMove: null as [number, number] | null,
  result: null as { correct: boolean; loss: number | null; listed: boolean } | null,
  showPv: false,
};

async function makePuzzlesFor(id: string, settings: GameSettings, moves: Move[], turns: (TurnAnalysis | null)[], color: Color) {
  const g = await matches.getGame(id);
  if (!g || g.puzzles !== undefined) return;
  const list = makePuzzles({ id, date: g.date, settings, moves }, turns, color, matches.encodeMoves);
  await matches.addPuzzles(id, list);
  if (list.length) toast(`${list.length} new puzzle${list.length === 1 ? "" : "s"} from this game. Find them under Puzzles.`, 4000);
  void refreshPuzzleCount();
}

/** Make puzzles for games reviewed before puzzles existed. */
async function backfillPuzzles() {
  const games = (await matches.listGames()).filter((g) => g.accuracy && g.puzzles === undefined && !g.local && !g.imported);
  pz.making = games.length;
  for (const g of games) {
    try {
      const turns = await matches.loadReview(g.id);
      if (!turns || !turns.every(Boolean)) continue;
      const list = makePuzzles({ id: g.id, date: g.date, settings: g.settings, moves: matches.decodeMoves(g.moves) }, turns, other(g.aiColor), matches.encodeMoves);
      await matches.addPuzzles(g.id, list);
    } catch (e) { console.warn("Couldn't make puzzles:", e); }
    pz.making--;
  }
  pz.making = 0;
}

async function loadPuzzleLists() {
  try { pz.all = await matches.listPuzzles(); } catch { pz.all = []; }
  const now = Date.now();
  const live = pz.all.filter((p) => !p.mastered);
  pz.due = live.filter((p) => p.due <= now).sort((a, b) => a.due - b.due || a.gameDate - b.gameDate);
  pz.upcoming = live.filter((p) => p.due > now).sort((a, b) => a.due - b.due);
}

async function refreshPuzzleCount() {
  await loadPuzzleLists();
  const c = $("puzzle-count");
  c.hidden = !pz.due.length;
  c.textContent = String(pz.due.length);
}

async function openPuzzles() {
  pz.state = "summary";
  pz.finished = false;
  practice = { game: new Game({ size: 9 }), color: BLACK, active: false, onPoint: () => undefined };
  show("puzzles");
  await backfillPuzzles().catch(() => undefined);
  await refreshPuzzleCount();
  if (view === "puzzles") { renderPuzzles(); if (usingPad) focusFirst($("puzzles"), pz.due.length ? "#pz-start" : "#pz-early"); }
}

function puzzlesBack() {
  if (pz.state !== "summary") {
    pz.state = "summary";
    practice = { game: new Game({ size: 9 }), color: BLACK, active: false, onPoint: () => undefined };
    void refreshPuzzleCount().then(() => { renderPuzzles(); if (usingPad) focusFirst($("puzzles")); });
    return renderPuzzles();
  }
  practice = null;
  show("home");
}

function startPuzzles(list: Puzzle[]) {
  if (!list.length) return;
  pz.queue = list.slice(0, 10);
  pz.index = 0;
  pz.firstTryRight = 0;
  loadPuzzle();
}

const currentPuzzle = () => pz.queue[pz.index] || null;

function loadPuzzle() {
  const p = currentPuzzle();
  if (!p) {
    pz.state = "summary";
    pz.finished = true;
    practice = { game: new Game({ size: 9 }), color: BLACK, active: false, onPoint: () => undefined };
    void refreshPuzzleCount().then(() => { if (view === "puzzles") { renderPuzzles(); if (usingPad) focusFirst($("puzzles")); } });
    return renderPuzzles();
  }
  pz.state = "solving";
  pz.firstTry = true;
  pz.myMove = null;
  pz.result = null;
  pz.showPv = false;
  const g = new Game(p.settings, matches.decodeMoves(p.moves));
  // Puzzles made before the engine knew about ko may name an illegal move (an
  // immediate ko recapture): keep only legal answers, and drop the puzzle if none are left.
  const legal = p.answers.filter((a) => a && g.isLegal(a[0], a[1], p.color));
  if (!p.best || !g.isLegal(p.best[0], p.best[1], p.color)) {
    if (!legal.length) {
      void matches.savePuzzle({ ...p, mastered: true }).catch(() => undefined);
      pz.queue.splice(pz.index, 1);
      return loadPuzzle();
    }
    p.best = legal[0];
    p.bestPv = [];
  }
  p.answers = legal;
  void matches.savePuzzle(p).catch(() => undefined);
  practice = { game: g, color: p.color, active: true, onPoint: puzzlePoint, onX: revealPuzzle, overlay: drawPuzzleOverlay };
  centerCursor(g.size);
  renderPuzzles();
}

async function puzzlePoint(x: number, y: number) {
  const p = currentPuzzle();
  if (!p || pz.state !== "solving" || !practice) return;
  const r = practice.game.tryPlay(x, y, p.color);
  if (!r.ok) return toast(r.error);
  pz.myMove = [x, y];
  playStone(r.captured.length);
  const listed = p.answers.some((a) => samePoint(a, [x, y]));
  let correct = listed, loss: number | null = listed ? null : null;
  if (!listed && engine.kind === "katago") {
    // Not one of KataGo's top moves from the review: ask KataGo about it now.
    pz.state = "checking";
    practice.active = false;
    renderPuzzles();
    try {
      const after = new Game(p.settings, [...matches.decodeMoves(p.moves), { color: p.color, type: "play", x, y }]);
      const t = await engine.analyze(after, null);
      if (currentPuzzle() !== p) return;
      const sign = p.color === BLACK ? 1 : -1;
      loss = Math.max(0, Math.round((p.bestLead - t.scoreLead) * sign * 10) / 10);
      correct = loss <= PUZZLE_TOLERANCE;
    } catch (e) {
      if (currentPuzzle() !== p) return;
      toast(`Couldn't check that move (${(e as Error).message}).`);
      pz.state = "solving"; pz.myMove = null; practice.active = true;
      return renderPuzzles();
    }
  }
  pz.result = { correct, loss, listed };
  pz.state = correct ? "right" : "wrong";
  practice.active = false;
  rumble(correct ? "right" : "wrong");
  if (pz.firstTry) {
    pz.firstTry = false;
    if (correct) pz.firstTryRight++;
    void matches.savePuzzle(schedule(p, correct)).catch(() => undefined);
  }
  renderPuzzles();
}

function revealPuzzle() {
  const p = currentPuzzle();
  if (!p || pz.state === "summary" || pz.state === "checking") return;
  if (pz.firstTry) { pz.firstTry = false; void matches.savePuzzle(schedule(p, false)).catch(() => undefined); }
  pz.state = "shown";
  pz.myMove = null;
  if (practice) practice.active = false;
  renderPuzzles();
}

function drawPuzzleOverlay(root: Element, bg: Game) {
  const p = currentPuzzle();
  if (!p || pz.state === "summary") return;
  // Where the mistake was played.
  if (p.played && bg.at(p.played[0], p.played[1]) === EMPTY && !(pz.myMove && samePoint(pz.myMove, p.played))) {
    svg("circle", { cx: p.played[0], cy: p.played[1], r: 0.3, class: "o-played", fill: "none" }, root);
    svg("line", { x1: p.played[0] - 0.17, y1: p.played[1] - 0.17, x2: p.played[0] + 0.17, y2: p.played[1] + 0.17, class: "o-played" }, root);
  }
  if (pz.myMove && !pz.showPv) drawStone(root, pz.myMove[0], pz.myMove[1], p.color === BLACK);
  const reveal = pz.state === "right" || pz.state === "shown";
  if (reveal && pz.showPv) {
    let color = p.color;
    p.bestPv.forEach((pt, i) => {
      if (pt && bg.at(pt[0], pt[1]) === EMPTY) {
        svg("circle", { cx: pt[0], cy: pt[1], r: 0.45, fill: color === BLACK ? "#111" : "#f5f5f5", stroke: "#666", "stroke-width": 0.02, opacity: 0.85 }, root);
        svg("text", { x: pt[0], y: pt[1] + LABEL_DY, class: "o-pv-num", fill: color === BLACK ? "#fff" : "#111" }, root).textContent = String(i + 1);
      }
      color = other(color);
    });
  } else if (reveal && p.best && !(pz.myMove && samePoint(pz.myMove, p.best))) {
    const [x, y] = p.best;
    svg("circle", { cx: x, cy: y, r: 0.36, class: "o-suggest o-suggest-a" }, root);
    svg("text", { x, y: y + LABEL_DY, class: "o-label", fill: "#2c6fbb" }, root).textContent = "A";
  }
}

function whenText(t: number) {
  const hours = Math.round((t - Date.now()) / 3600000);
  if (hours <= 1) return "within the hour";
  if (hours < 24) return `in about ${hours} hours`;
  const days = Math.round(hours / 24);
  return days === 1 ? "tomorrow" : `in ${days} days`;
}

function renderPuzzles() {
  renderBoard();
  const summary = pz.state === "summary";
  $("pz-summary").hidden = !summary;
  $("pz-play").hidden = summary;
  if (summary) {
    const lines: string[] = [];
    if (pz.finished && pz.queue.length) lines.push(`<b>Done!</b> You got ${pz.firstTryRight} of ${pz.queue.length} right on the first try.`);
    const total = pz.all.length, mastered = pz.all.filter((p) => p.mastered).length;
    if (!total) {
      lines.push("Puzzles come from your own games. Review a finished game, and every move where you lost 5 or more points becomes a puzzle: the position before your mistake, where you look for a better move.");
      if (pz.making) lines.push("Making puzzles from your reviewed games…");
    } else {
      if (pz.due.length) lines.push(`<b>${pz.due.length} puzzle${pz.due.length === 1 ? "" : "s"} ready.</b> Each is a position from your games where you made a mistake. Find a better move.`);
      else lines.push(`No puzzles due right now.${pz.upcoming.length ? ` The next one is ready ${whenText(pz.upcoming[0].due)}.` : ""}`);
      lines.push(`<span class="note">${total} puzzle${total === 1 ? "" : "s"} · ${mastered} mastered. Get one right on the first try 4 times in a row (they come back after a few days, then longer) to master it.</span>`);
    }
    $("pz-summary-text").innerHTML = lines.map((l) => `<p>${l}</p>`).join("");
    const start = $<HTMLButtonElement>("pz-start");
    start.hidden = !pz.due.length;
    start.textContent = `Start (${Math.min(10, pz.due.length)})`;
    $("pz-early").hidden = !pz.upcoming.length || !!pz.due.length;
    return;
  }
  const p = currentPuzzle()!;
  const n = p.settings.size;
  const pt = (q: [number, number] | null) => (q ? coordName(q[0], q[1], n) : "pass");
  $("pz-progress").textContent = `Puzzle ${pz.index + 1} of ${pz.queue.length}`;
  $("pz-prompt").textContent = `${colorName(p.color)} to play`;
  const when = new Date(p.gameDate).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  $("pz-context").innerHTML = `From your ${n}×${n} game on ${when}, move ${p.k}. You played <b>${pt(p.played)}</b> (red mark) and lost about ${p.loss} points. Find something better.`;
  const fb = $("pz-feedback");
  const res = pz.result;
  fb.className = "pz-feedback";
  fb.hidden = pz.state === "solving";
  if (pz.state === "checking") fb.textContent = "Asking KataGo about that move…";
  else if (pz.state === "right" && res) {
    fb.classList.add("right");
    const isBest = pz.myMove && samePoint(pz.myMove, p.best);
    fb.innerHTML = `<b>Correct!</b> ${pt(pz.myMove)} ${isBest ? "is KataGo's top choice." : `works well${res.loss ? ` (only ${res.loss} points behind the best move)` : ""}. KataGo's top choice was <span class="mk a">A</span> ${pt(p.best)}.`}`;
  } else if (pz.state === "wrong" && res) {
    fb.classList.add("wrong");
    fb.innerHTML = `<b>Not quite.</b> ${res.loss !== null ? `That loses about ${res.loss} points compared with the best move.` : engine.kind === "katago" ? "That isn't one of the good moves here." : "That isn't one of KataGo's top moves here (KataGo isn't running, so other moves can't be checked)."} Try again, or show the answer.`;
  } else if (pz.state === "shown") {
    fb.innerHTML = `The best move was <span class="mk a">A</span> <b>${pt(p.best)}</b>. This puzzle comes back tomorrow.`;
  }
  const reveal = pz.state === "right" || pz.state === "shown";
  $("pz-retry").hidden = pz.state !== "wrong";
  $("pz-show").hidden = !(pz.state === "wrong" || pz.state === "solving");
  $("pz-pv").hidden = !reveal || !p.bestPv.length;
  $("pz-pv").textContent = pz.showPv ? "Hide KataGo's idea" : "Show KataGo's idea";
  $("pz-next").hidden = !reveal;
  $("pz-next").textContent = pz.index + 1 < pz.queue.length ? "Next puzzle" : "Finish";
  padHint("pz-hints", pz.state === "solving" ? "D-pad move · A play · X show answer · B back" : "D-pad choose · A press · B back");
  if (usingPad && pz.state !== "solving" && pz.state !== "checking" && !navItems($("puzzles")).includes(document.activeElement as HTMLElement)) {
    focusFirst($("puzzles"), pz.state === "wrong" ? "#pz-retry" : "#pz-next");
  }
}

// ---------- Lessons ----------
const ls = {
  lesson: -1,
  step: 0,
  parsed: null as Parsed | null,
  status: "task" as "task" | "done" | "wrong" | "info",
  message: "",
};
let lessonsDone: Record<string, boolean> = store.get<Record<string, boolean>>("pocket.lessons") ?? {};

function openLessons() {
  ls.lesson = -1;
  practice = { game: new Game({ size: 9 }), color: BLACK, active: false, onPoint: () => undefined };
  show("lessons");
  if (usingPad) focusLessonList();
}

function focusLessonList() {
  // The first lesson not yet done.
  const next = LESSONS.find((l) => !lessonsDone[l.id]) ?? LESSONS[0];
  focusFirst($("lessons"), `#ls-list button[data-lesson="${next.id}"]`);
}

function lessonsBack() {
  if (ls.lesson >= 0) {
    ls.lesson = -1;
    practice = { game: new Game({ size: 9 }), color: BLACK, active: false, onPoint: () => undefined };
    renderLessons();
    if (usingPad) focusLessonList();
    return;
  }
  practice = null;
  show("home");
}

function openLesson(i: number) {
  ls.lesson = i;
  ls.step = 0;
  loadStep();
}

function loadStep() {
  const step = LESSONS[ls.lesson].steps[ls.step];
  ls.parsed = parseBoard(step.board);
  ls.status = step.goal.kind === "info" ? "info" : "task";
  ls.message = "";
  practice = {
    game: ls.parsed.game, color: BLACK, active: ls.status === "task",
    onPoint: lessonPoint, onX: loadStep, overlay: drawLessonOverlay,
  };
  centerCursor(9);
  renderLessons();
  if (usingPad && ls.status === "info") focusFirst($("lessons"), "#ls-next");
}

function lessonPoint(x: number, y: number) {
  if (ls.status !== "task" || !ls.parsed || !practice) return;
  const step = LESSONS[ls.lesson].steps[ls.step];
  const o: Outcome = judge(step, ls.parsed, practice.game, x, y);
  if (o.status === "illegal") return toast(o.error);
  if (step.goal.kind !== "illegal") playStone(o.captured);
  if (o.reply) setTimeout(() => playStone(o.replyCaptured ?? 0), 350);
  if (o.status === "done") {
    ls.status = "done";
    ls.message = step.success ?? "Well done!";
    practice.active = false;
    setTimeout(() => rumble("right"), o.reply ? 500 : 120);
  } else if (o.status === "wrong") {
    ls.status = "wrong";
    ls.message = o.message;
    practice.active = false;
    setTimeout(() => rumble("wrong"), o.reply ? 500 : 120);
  }
  renderLessons();
  if (usingPad && ls.status !== "task") focusFirst($("lessons"), ls.status === "wrong" ? "#ls-retry" : "#ls-next");
}

function lessonNext() {
  const lesson = LESSONS[ls.lesson];
  if (ls.step + 1 < lesson.steps.length) { ls.step++; return loadStep(); }
  lessonsDone[lesson.id] = true;
  store.set("pocket.lessons", lessonsDone);
  if (ls.lesson + 1 < LESSONS.length) { toast(`Lesson complete: ${lesson.title.replace(/^\d+\.\s*/, "")}`); return openLesson(ls.lesson + 1); }
  toast("You've finished all the lessons! Try a 9×9 game against the computer.", 5000);
  lessonsBack();
}

function drawLessonOverlay(root: Element, g: Game) {
  if (!ls.parsed) return;
  for (const [x, y] of ls.parsed.marks) {
    if (g.at(x, y) !== EMPTY) continue;
    svg("polygon", { points: `${x},${y - 0.26} ${x + 0.24},${y + 0.16} ${x - 0.24},${y + 0.16}`, class: "o-mark" }, root);
  }
}

function renderLessons() {
  renderBoard();
  const listMode = ls.lesson < 0;
  $("ls-list").hidden = !listMode;
  $("ls-summary").hidden = !listMode;
  $("ls-step").hidden = listMode;
  if (listMode) {
    const list = $("ls-list");
    if (!list.childElementCount) {
      LESSONS.forEach((l, i) => {
        const b = document.createElement("button");
        b.className = "hist-item";
        b.dataset.nav = "";
        b.dataset.lesson = l.id;
        b.onclick = () => openLesson(i);
        list.appendChild(b);
      });
    }
    for (const b of list.querySelectorAll<HTMLButtonElement>("button")) {
      const l = LESSONS.find((x) => x.id === b.dataset.lesson)!;
      b.innerHTML = `<span class="h-top"><span class="h-res">${l.title}</span><span class="h-date">${lessonsDone[l.id] ? "✓ Done" : `${l.steps.length} step${l.steps.length === 1 ? "" : "s"}`}</span></span><span class="h-sub">${l.blurb}</span>`;
    }
    const doneCount = LESSONS.filter((l) => lessonsDone[l.id]).length;
    $("ls-summary").textContent = doneCount ? `${doneCount} of ${LESSONS.length} lessons done.` : "Start with lesson 1. Each lesson takes a minute or two.";
    padHint("ls-hints", "D-pad choose · A open · B back");
    return;
  }
  const lesson = LESSONS[ls.lesson];
  const step = lesson.steps[ls.step];
  $("ls-title").textContent = lesson.title;
  $("ls-progress").textContent = `Step ${ls.step + 1} of ${lesson.steps.length}`;
  $("ls-text").textContent = step.text;
  const fb = $("ls-feedback");
  fb.hidden = !(ls.status === "done" || ls.status === "wrong");
  fb.className = `pz-feedback ${ls.status === "done" ? "right" : ls.status === "wrong" ? "wrong" : ""}`;
  fb.innerHTML = ls.status === "done" ? `<b>Yes!</b> ${ls.message}` : ls.status === "wrong" ? `<b>Not quite.</b> ${ls.message}` : "";
  $("ls-retry").hidden = ls.status !== "wrong";
  const next = $("ls-next");
  next.hidden = !(ls.status === "done" || ls.status === "info");
  const last = ls.step + 1 >= lesson.steps.length;
  next.textContent = !last ? "Next" : ls.lesson + 1 < LESSONS.length ? "Next lesson" : "Finish";
  padHint("ls-hints", ls.status === "task" ? "D-pad move · A play · X start over · B lessons" : "D-pad choose · A press · B lessons");
}

// Puzzle badge on the home screen.
void refreshPuzzleCount();

// ---------- Playing a friend online ----------
let myName = cleanName(profiles.activeProfile().name) || defaultName();
let link: GameLink | null = null;
let netStatus: LinkStatus = "connecting";
let netError: LinkError | undefined;
let friendMode: "menu" | "hosting" | "joining" = "menu";
let pendingHost: { code: string; token: string; settings: GameSettings; hostColor: Color } | null = null;
let joinCode = "";
let joinError = "";
let pendingUndo: number | null = null;
let rematchAsked = false;
let friendLeft = false;

function netSend(m: Msg) { link?.send(m); }

/** Is the current session the online game this link is for? */
function onlineSession(): Session | null {
  return session?.online && link && session.online.code === link.code ? session : null;
}

function openLink(code: string, role: Role, token: string) {
  link?.close();
  netStatus = "connecting";
  netError = undefined;
  const l = new GameLink({
    code, role, token,
    // For testing against a local matchmaker.
    url: store.get<string>("pocket.matchmaker") ?? undefined,
    onMessage: (d) => { if (link === l) onNetMessage(d); },
    onStatus: (st, detail) => { if (link === l) onNetStatus(st, detail); },
  });
  link = l;
  l.start();
}

/** Leave the online game for good (after it's over, or when starting another game). */
function leaveOnline() {
  if (!link) return;
  netSend({ t: "bye" });
  const l = link;
  link = null;
  // Give the goodbye a moment to go out; the host also closes the room.
  setTimeout(() => l.close(l.role === "host"), 300);
}

function netLabel(st: LinkStatus, opp: string): [string, string] {
  switch (st) {
    case "direct": return ["ok", "Connected"];
    case "relay": return ["ok", "Connected (through the server)"];
    case "waiting": return ["warn", `Waiting for ${opp} to come back…`];
    case "linking":
    case "connecting": return ["warn", "Connecting…"];
    case "offline": return ["bad", "Connection lost. Reconnecting…"];
    default: return ["bad", "Disconnected"];
  }
}

function onNetStatus(st: LinkStatus, detail?: LinkError) {
  netStatus = st;
  netError = detail;
  if (st === "direct" || st === "relay") greet();
  if (st === "error") {
    if (friendMode === "hosting" && detail === "in-use" && pendingHost && !session?.online) {
      // Someone else has this code: pick another.
      return hostGame();
    }
    if (view === "game" && session?.online) {
      toast(detail === "ended" ? "This online game was closed." : "Couldn't reconnect to this game.", 5000);
    }
  }
  if (view === "friend") renderFriend();
  if (view === "game") renderGame();
}

/** First thing after connecting: share our state, or say hello if we have no game yet. */
function greet() {
  const s = onlineSession();
  if (s) return sendState(s);
  if (link?.role === "guest") netSend({ t: "hello", v: PROTOCOL, name: myName });
}

function sendState(s: Session) {
  const o = s.online!;
  const hostColor = o.role === "host" ? humanColor() : s.aiColor;
  netSend({
    t: "state", v: PROTOCOL, name: myName, settings: s.settings, hostColor,
    moves: matches.encodeMoves(s.moves), phase: s.phase, dead: s.dead,
    accepted: o.myAccepted, resignedBy: o.resignedBy,
  });
}

function newOnlineSession(settings: GameSettings, myColor: Color, role: Role, code: string, token: string, oppName: string): Session {
  return {
    settings, moves: [], phase: "playing", dead: [], result: null, aiColor: other(myColor), level: "online",
    online: { code, role, token, oppName, myAccepted: false, theirAccepted: false, resignedBy: null },
  };
}

function beginOnline(s: Session) {
  pendingUndo = null;
  rematchAsked = false;
  friendLeft = false;
  aiRequest++;
  thinking = false;
  session = s;
  game = new Game(s.settings, s.moves);
  cursor = [Math.floor(game.size / 2), Math.floor(game.size / 2)];
  pendingHost = null;
  friendMode = "menu";
  saveSession();
  show("game");
  rumble("right");
  toast(`Playing ${s.online!.oppName}. You're ${colorName(humanColor())}.`, 4000);
}

function onNetMessage(raw: unknown) {
  if (!isMsg(raw) || !link) return;
  const m = raw;
  const s = onlineSession();
  const opp = s?.online?.oppName ?? "Your friend";
  switch (m.t) {
    case "hello": {
      if (link.role !== "host") return;
      const name = cleanName(m.name) || "Friend";
      if (s) { s.online!.oppName = name; saveSession(); return sendState(s); }
      if (!pendingHost || pendingHost.code !== link.code) return;
      const p = pendingHost;
      const ns = newOnlineSession(p.settings, p.hostColor, "host", p.code, p.token, name);
      netSend({ t: "start", v: PROTOCOL, name: myName, settings: p.settings, hostColor: p.hostColor });
      return beginOnline(ns);
    }
    case "start": {
      if (link.role !== "guest") return;
      // A new game replaces a finished one (a rematch); otherwise just re-sync.
      if (s && s.phase !== "over") return sendState(s);
      const ns = newOnlineSession(m.settings, other(m.hostColor), "guest", link.code, tokenFor(link.code), cleanName(m.name) || "Friend");
      return beginOnline(ns);
    }
    case "state": return applyState(m);
    case "state?": if (s) sendState(s); return;
    case "move": {
      if (!s || s.phase !== "playing") return;
      if (m.n < game.moves.length) return; // already have it
      if (m.n > game.moves.length || game.toMove !== s.aiColor) return netSend({ t: "state?" });
      if (m.pass) {
        if (!game.pass(s.aiColor).ok) return netSend({ t: "state?" });
        toast(`${opp} passed.`);
      } else {
        const r = game.play(m.x ?? -1, m.y ?? -1, s.aiColor);
        if (!r.ok) return netSend({ t: "state?" });
        playStone(r.captured.length);
      }
      return afterMove();
    }
    case "resign": {
      if (!s || s.phase === "over") return;
      s.online!.resignedBy = m.color;
      s.result = { winner: other(m.color), reason: "resign" };
      s.phase = "over";
      finishGame(s);
      toast(`${opp} resigned.`);
      return render();
    }
    case "dead": {
      if (!s || s.phase !== "scoring") return;
      s.dead = m.dead.filter((p) => Number.isInteger(p) && p >= 0 && p < game.size * game.size);
      s.online!.myAccepted = false;
      s.online!.theirAccepted = false;
      saveSession();
      return render();
    }
    case "accept": {
      if (!s || s.phase !== "scoring") return;
      if (!sameSet(m.dead, s.dead)) {
        s.dead = m.dead.slice();
        s.online!.myAccepted = false;
        toast(`${opp} accepted with different dead stones. Check them, then accept.`, 5000);
      }
      s.online!.theirAccepted = true;
      saveSession();
      return maybeFinishOnlineScore();
    }
    case "resume": return resumePlay(true);
    case "undo?": return void answerUndo(m.n);
    case "undo!": {
      if (!s || pendingUndo !== m.n) return;
      pendingUndo = null;
      if (!m.ok) { toast(`${opp} said no to the undo.`); return renderGame(); }
      if (game.moves.length === m.n) takeBack();
      toast("Move taken back.");
      return;
    }
    case "bye": if (s && s.phase === "over") { friendLeft = true; toast(`${opp} left.`); renderGame(); } return;
    case "rematch?": return void answerRematch();
    case "rematch!": {
      if (!rematchAsked) return;
      rematchAsked = false;
      if (!m.ok) { toast(`${opp} doesn't want a rematch right now.`); return renderGame(); }
      if (link.role === "host") startRematch();
      return; // the guest waits for the host's "start"
    }
  }
}

/** Bring our game in line with the other side's after a (re)connection. */
function applyState(m: Extract<Msg, { t: "state" }>) {
  if (!link) return;
  let s = onlineSession();
  if (!s) {
    if (link.role !== "guest") return;
    s = newOnlineSession(m.settings, other(m.hostColor), "guest", link.code, tokenFor(link.code), cleanName(m.name) || "Friend");
    beginOnline(s);
  }
  const o = s.online!;
  o.oppName = cleanName(m.name) || o.oppName;
  const theirs = matches.decodeMoves(m.moves);
  if (mergeMoves(s.moves, theirs, o.role === "host") === "adopt") {
    try {
      game = new Game(s.settings, theirs);
      s.moves = theirs;
      if (s.phase === "over") { /* keep our finished game */ }
      else if (game.bothPassed && s.phase === "playing") { s.phase = "scoring"; s.dead = []; }
      else if (!game.bothPassed && s.phase === "scoring") { s.phase = "playing"; s.dead = []; }
    } catch { netSend({ t: "state?" }); }
  }
  if (s.phase !== "over") {
    if (m.phase === "over" && m.resignedBy) {
      o.resignedBy = m.resignedBy;
      s.result = { winner: other(m.resignedBy), reason: "resign" };
      s.phase = "over";
      finishGame(s);
    } else if (m.phase === "over") {
      // They finished scoring (we must have missed their last accept).
      s.dead = m.dead.slice();
      s.phase = "scoring";
      o.myAccepted = true;
      o.theirAccepted = true;
      maybeFinishOnlineScore();
    } else if (m.phase === "scoring" && s.phase === "scoring") {
      if (!sameSet(m.dead, s.dead) && o.role === "guest") { s.dead = m.dead.slice(); o.myAccepted = false; }
      o.theirAccepted = m.accepted && sameSet(m.dead, s.dead);
      maybeFinishOnlineScore();
    } else if (m.phase === "playing" && s.phase === "scoring" && !game.bothPassed) {
      s.phase = "playing";
      s.dead = [];
    }
  }
  saveSession();
  render();
}

function maybeFinishOnlineScore() {
  const s = session;
  if (!s?.online || s.phase !== "scoring") return render();
  if (s.online.myAccepted && s.online.theirAccepted) {
    const score = game.score(new Set(s.dead));
    s.result = { winner: score.winner, reason: "score", score };
    s.phase = "over";
    finishGame(s);
    if (usingPad) focusFirst($("over"));
  }
  render();
}

/** Online undo: you may take back your last move until your friend replies to it. */
function canAskUndo() {
  const s = session;
  if (!s?.online || s.phase !== "playing" || pendingUndo !== null) return false;
  const last = game.moves[game.moves.length - 1];
  return !!last && last.color === humanColor();
}
function askUndo() {
  const s = session!;
  if (!canAskUndo()) return toast("You can only take back your last move, before your friend replies.");
  if (!link?.connected) return toast("Not connected right now.");
  pendingUndo = game.moves.length;
  netSend({ t: "undo?", n: pendingUndo });
  toast(`Asked ${s.online!.oppName} to let you take back your move…`);
  renderGame();
}
async function answerUndo(n: number) {
  const s = onlineSession();
  const last = game.moves[game.moves.length - 1];
  if (!s || s.phase !== "playing" || n !== game.moves.length || !last || last.color !== s.aiColor) {
    return netSend({ t: "undo!", n, ok: false });
  }
  const ok = await confirmBox(`${s.online!.oppName} wants to take back their last move. Allow it?`);
  if (ok && game.moves.length === n) takeBack();
  netSend({ t: "undo!", n, ok: ok && game.moves.length === n - 1 });
}
function takeBack() {
  const s = session!;
  game = game.undone(1);
  s.moves = game.moves.slice();
  saveSession();
  render();
}

// ----- The Play a friend screen -----
function tokenFor(code: string): string {
  const all = store.get<Record<string, string>>("pocket.tokens") ?? {};
  if (!all[code]) {
    all[code] = newToken();
    // Keep the list short.
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - 20))) delete all[k];
    store.set("pocket.tokens", all);
  }
  return all[code];
}

function openFriend(mode: typeof friendMode = "menu") {
  friendMode = mode;
  joinError = "";
  show("friend");
  renderFriend();
  if (usingPad) focusFirst($("friend"), mode === "joining" ? "#fr-keys button" : "#fr-host");
}

function friendBack() {
  if (friendMode === "hosting") {
    link?.close(true);
    link = null;
    pendingHost = null;
    friendMode = "menu";
    renderFriend();
    if (usingPad) focusFirst($("friend"), "#fr-host");
    return;
  }
  if (friendMode === "joining") {
    if (link && !session?.online) { link.close(); link = null; }
    friendMode = "menu";
    renderFriend();
    if (usingPad) focusFirst($("friend"), "#fr-join");
    return;
  }
  show("home");
}

function hostGame() {
  const p = prefs;
  const settings = normalizeSettings({
    size: p.size as 9 | 13 | 19, rules: p.rules, handicap: p.handicap,
    komi: p.komi ?? defaultKomi(p.rules, p.handicap),
  });
  const color = p.color === "random" ? (Math.random() < 0.5 ? "black" : "white") : p.color;
  const code = newCode();
  pendingHost = { code, token: tokenFor(code), settings, hostColor: color === "white" ? WHITE : BLACK };
  friendMode = "hosting";
  openLink(code, "host", pendingHost.token);
  renderFriend();
  if (usingPad) focusFirst($("friend"), "#fr-share");
}

function joinGame() {
  const code = cleanCode(joinCode);
  if (!validCode(code)) { joinError = "Codes are 5 letters and numbers, like K7P4X."; return renderFriend(); }
  joinError = "";
  openLink(code, "guest", tokenFor(code));
  renderFriend();
}

function inviteUrl(code: string) {
  const u = new URL(document.baseURI);
  u.search = `?join=${code}`;
  u.hash = "";
  return u.toString();
}

async function shareCode() {
  if (!pendingHost) return;
  const url = inviteUrl(pendingHost.code);
  const text = `Play Go with me in Go Pocket! Code: ${pendingHost.code}`;
  try {
    if (navigator.share) { await navigator.share({ title: "Go Pocket", text, url }); return; }
  } catch { /* cancelled; fall back to copying */ }
  try { await navigator.clipboard.writeText(`${text}\n${url}`); toast("Invite link copied."); }
  catch { toast(`Tell your friend the code: ${pendingHost.code}`, 5000); }
}

const JOIN_ERRORS: Partial<Record<LinkError, string>> = {
  "no-game": "No game with that code. Check it with your friend; their Play a friend screen must still be open.",
  full: "That game already has two players.",
  ended: "That game has finished.",
  unreachable: "Couldn't reach the Go Pocket server. Check your internet connection.",
};

function renderFriend() {
  $("fr-menu").hidden = friendMode !== "menu";
  $("fr-hosting").hidden = friendMode !== "hosting";
  $("fr-joining").hidden = friendMode !== "joining";
  if (friendMode === "menu") {
    const nameEl = $<HTMLInputElement>("fr-name");
    if (document.activeElement !== nameEl) nameEl.value = myName;
    const size = prefs.size, komi = prefs.komi ?? defaultKomi(prefs.rules, prefs.handicap);
    const col = prefs.color === "random" ? "a random colour" : prefs.color === "white" ? "White" : "Black";
    $("fr-settings").textContent = `If you host: ${size}×${size}, ${prefs.rules === "chinese" ? "Chinese" : "Japanese"} rules, komi ${komi}${prefs.handicap ? `, ${prefs.handicap} handicap` : ""}, and you play ${col}. Change these on the home screen.`;
  } else if (friendMode === "hosting") {
    const code = pendingHost?.code ?? "";
    $("fr-code").textContent = code;
    $("fr-host-status").textContent =
      netStatus === "connecting" || netStatus === "offline" ? "Connecting to the server…"
        : netStatus === "error" ? (netError === "unreachable" ? JOIN_ERRORS.unreachable! : "Something went wrong. Go back and host again.")
        : "Waiting for your friend to join…";
  } else {
    const input = $<HTMLInputElement>("fr-code-input");
    if (document.activeElement !== input) input.value = joinCode;
    const keys = $("fr-keys");
    if (!keys.childElementCount) {
      for (const ch of "ABCDEFGHJKLMNPQRSTUVWXYZ23456789") {
        const b = document.createElement("button");
        b.textContent = ch;
        b.dataset.nav = "";
        b.onclick = () => { if (joinCode.length < 5) joinCode += ch; joinError = ""; renderFriend(); };
        keys.appendChild(b);
      }
      const del = document.createElement("button");
      del.textContent = "⌫";
      del.className = "wide-key";
      del.dataset.nav = "";
      del.setAttribute("aria-label", "Delete");
      del.onclick = () => { joinCode = joinCode.slice(0, -1); joinError = ""; renderFriend(); };
      keys.appendChild(del);
    }
    const connecting = !!link && link.role === "guest" && !session?.online && link.code === joinCode && netStatus !== "error";
    $<HTMLButtonElement>("fr-join-go").disabled = joinCode.length !== 5 || connecting;
    const st = $("fr-join-status");
    st.textContent = joinError
      || (link && link.role === "guest" && netStatus === "error" ? JOIN_ERRORS[netError!] ?? "Couldn't join that game." : "")
      || (connecting ? "Connecting…" : "");
  }
}

// Opened from an invite link (…?join=CODE): go straight to joining.
{
  const q = new URLSearchParams(location.search);
  const code = cleanCode(q.get("join") ?? "");
  if (code) {
    history.replaceState(history.state, "", location.pathname);
    if (validCode(code)) { joinCode = code; openFriend("joining"); }
  }
}

function escapeHtml(t: string) {
  return t.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

// ---------- Profiles ----------
let profMode: "main" | "edit" | "switch" | "new" = "main";
let draft: profiles.Profile = { ...profiles.activeProfile() };

function avatarHtml(p: Pick<profiles.Profile, "icon" | "color">, cls = "avatar") {
  return `<span class="${cls}" style="background:${p.color}">${p.icon}</span>`;
}

function renderProfileChip() {
  const p = profiles.activeProfile();
  $("prof-chip").innerHTML = `${avatarHtml(p)}<span class="pc-name">${escapeHtml(p.name)}</span>`;
  $("prof-chip").title = "Your profile";
}

async function openProfile() {
  profMode = "main";
  show("profile");
  await renderProfile();
  if (usingPad) focusFirst($("profile"), "#pf-edit");
}

function profileBack() {
  if (profMode !== "main") {
    profMode = "main";
    void renderProfile().then(() => { if (usingPad) focusFirst($("profile"), "#pf-edit"); });
    return;
  }
  show("home");
}

function statGames(list: HistoryGame[]): StatGame[] {
  return list.map((g) => ({
    date: g.date, level: g.level, opponent: g.opponent, local: g.local || g.imported, winner: g.winner, aiColor: g.aiColor,
    size: g.settings.size, handicap: g.settings.handicap ?? 0, accuracy: g.accuracy?.you,
  }));
}
const recText = (r: { wins: number; losses: number; draws: number }) =>
  `${r.wins}–${r.losses}${r.draws ? `–${r.draws}` : ""}`;

async function renderProfile() {
  const p = profiles.activeProfile();
  $("pf-avatar").outerHTML = avatarHtml(p, "avatar big\" id=\"pf-avatar");
  $("pf-name").textContent = p.name;
  for (const id of ["pf-main", "pf-editor", "pf-switcher"]) $(id).hidden = true;
  $(profMode === "main" ? "pf-main" : profMode === "switch" ? "pf-switcher" : "pf-editor").hidden = false;

  if (profMode === "edit" || profMode === "new") {
    $("pf-editor-title").textContent = profMode === "new" ? "New profile" : "Edit profile";
    const name = $<HTMLInputElement>("pf-name-input");
    if (document.activeElement !== name) name.value = draft.name;
    name.oninput = () => { draft.name = name.value; renderDraftPreview(); };
    const icons = $("pf-icons");
    icons.replaceChildren(...profiles.ICONS.map((ic) => {
      const b = document.createElement("button");
      b.textContent = ic;
      b.dataset.nav = "";
      b.className = ic === draft.icon ? "sel" : "";
      b.onclick = () => { draft.icon = ic; renderProfile(); };
      return b;
    }));
    const colors = $("pf-colors");
    colors.replaceChildren(...profiles.COLORS.map((c) => {
      const b = document.createElement("button");
      b.style.background = c;
      b.dataset.nav = "";
      b.className = c === draft.color ? "sel" : "";
      b.setAttribute("aria-label", "Colour");
      b.onclick = () => { draft.color = c; renderProfile(); };
      return b;
    }));
    $("pf-save").textContent = profMode === "new" ? "Create and switch" : "Save";
    $("pf-delete").hidden = profMode === "new" || profiles.listProfiles().length <= 1;
    renderDraftPreview();
    return;
  }
  if (profMode === "switch") {
    const list = $("pf-list");
    list.replaceChildren(...profiles.listProfiles().map((q) => {
      const b = document.createElement("button");
      b.className = "hist-item pf-item";
      b.dataset.nav = "";
      b.innerHTML = `<span class="h-top"><span class="h-res">${avatarHtml(q)} ${escapeHtml(q.name)}</span><span class="h-date">${q.id === p.id ? "Current" : ""}</span></span>`;
      b.onclick = () => { if (q.id !== p.id) { leaveOnlineQuietly(); profiles.switchTo(q.id); } else profileBack(); };
      return b;
    }));
    return;
  }

  // Stats
  let games: HistoryGame[] = [];
  try { games = await matches.listGames(); } catch { /* unavailable */ }
  if (view !== "profile" || profMode !== "main") return;
  const sg = statGames(games);
  const sum = summarize(sg, AI_LEVELS.map((l) => l.id));
  const rank = estimateRank(sg);
  const parts: string[] = [];
  parts.push(rank
    ? `<p class="pf-rank">About <b>${rank.label}</b></p><p class="note">Estimated from your last ${rank.games} games against the computer: likely between ${rank.low} and ${rank.high}. It firms up the more you play.</p>`
    : `<p class="pf-rank">Rank: <b>not yet known</b></p><p class="note">Play at least 5 finished games against the computer and Go Pocket will estimate your rank.</p>`);
  const t = sum.total;
  const nGames = t.wins + t.losses + t.draws;
  parts.push(`<p>${nGames} game${nGames === 1 ? "" : "s"} saved · ${t.wins} won · ${t.losses} lost${t.draws ? ` · ${t.draws} drawn` : ""}</p>`);
  if (sum.accuracy) {
    const a = sum.accuracy;
    const trend = a.earlier === null ? "" : a.recent > a.earlier ? ` (up from ${a.earlier}%)` : a.recent < a.earlier ? ` (down from ${a.earlier}%)` : " (same as before)";
    parts.push(`<p>Accuracy: <b>${a.recent}%</b> over your last ${a.count} reviewed game${a.count === 1 ? "" : "s"}${trend}</p>`);
  }
  if (sum.byLevel.length) {
    parts.push(`<table class="pf-table"><tr><th>Against the computer</th><th>Won–lost</th></tr>${sum.byLevel.map((r) => `<tr><td>${findLevel(r.level).label}</td><td>${recText(r.rec)}</td></tr>`).join("")}</table>`);
  }
  if (sum.byFriend.length) {
    parts.push(`<table class="pf-table"><tr><th>Against friends</th><th>Won–lost</th></tr>${sum.byFriend.map((r) => `<tr><td>${escapeHtml(r.name)}</td><td>${recText(r.rec)}</td></tr>`).join("")}</table>`);
  }
  parts.push(progressCharts(sg));
  $("pf-stats").innerHTML = parts.join("");
  wireChartReadouts($("pf-stats"));
  $("pf-note").textContent = `Stats come from Match history, which keeps your ${keepGames} newest games.`;
}

function renderDraftPreview() {
  $("pf-preview").innerHTML = `${avatarHtml(draft, "avatar big")}<span>${escapeHtml(cleanName(draft.name) || "Your name")}</span>`;
}

function saveDraft() {
  const name = cleanName(draft.name);
  if (!name) return toast("Type a name first.");
  if (profMode === "new") {
    const p = profiles.createProfile(name, draft.icon, draft.color);
    leaveOnlineQuietly();
    return profiles.switchTo(p.id);
  }
  profiles.updateProfile({ name, icon: draft.icon, color: draft.color });
  myName = name;
  renderProfileChip();
  profMode = "main";
  void renderProfile();
  toast("Profile saved.");
}

async function deleteThisProfile() {
  const p = profiles.activeProfile();
  if (profiles.listProfiles().length <= 1) return toast("You need at least one profile.");
  if (!(await confirmBox(`Delete ${p.name}'s profile? Their games, reviews, puzzles, lesson progress and settings are deleted for good. Make a backup first if you might want them back.`))) return;
  leaveOnlineQuietly();
  await profiles.deleteProfile(p.id);
  profiles.switchTo(profiles.listProfiles()[0].id);
}

/** Close an online connection without ending the friend's game (it can be rejoined). */
function leaveOnlineQuietly() {
  link?.close();
  link = null;
}

interface BackupFile {
  format: "go-pocket-profile";
  version: 1;
  exported: number;
  profile: { name: string; icon: string; color: string };
  settings: Record<string, string>;
  data: matches.ProfileData;
}

async function backupProfile() {
  const p = profiles.activeProfile();
  let data: matches.ProfileData;
  try { data = await matches.dumpAll(); }
  catch { return toast("Couldn't read this profile's games."); }
  const file: BackupFile = {
    format: "go-pocket-profile", version: 1, exported: Date.now(),
    profile: { name: p.name, icon: p.icon, color: p.color },
    settings: profiles.exportSettings(), data,
  };
  const blob = new Blob([JSON.stringify(file)], { type: "application/json" });
  const day = new Date().toISOString().slice(0, 10);
  const fname = `go-pocket-${p.name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "") || "profile"}-${day}.json`;
  // Prefer the share sheet on phones (save to Drive, Files, email…), else download.
  try {
    const f = new File([blob], fname, { type: "application/json" });
    if (navigator.canShare?.({ files: [f] }) && navigator.share) {
      await navigator.share({ files: [f], title: "Go Pocket backup" });
      return toast("Backup shared.");
    }
  } catch (e) {
    if ((e as Error).name === "AbortError") return;
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = fname;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
  toast(`Backup saved as ${fname} (${fmtBytes(blob.size)}).`, 5000);
}

async function restoreProfile(f: File) {
  let file: BackupFile;
  try {
    file = JSON.parse(await f.text());
    if (file.format !== "go-pocket-profile" || !file.data || !Array.isArray(file.data.games)) throw new Error("not a backup");
  } catch {
    return toast("That file isn't a Go Pocket backup.", 4000);
  }
  const taken = new Set(profiles.listProfiles().map((q) => q.name));
  let name = cleanName(file.profile?.name ?? "") || "Restored";
  for (let i = 2; taken.has(name); i++) name = `${cleanName(file.profile?.name ?? "Restored").slice(0, 12)} ${i}`;
  const icon = profiles.ICONS.includes(file.profile?.icon) ? file.profile.icon : profiles.ICONS[0];
  const color = profiles.COLORS.includes(file.profile?.color) ? file.profile.color : profiles.COLORS[0];
  const n = file.data.games.length;
  if (!(await confirmBox(`Restore "${name}" with ${n} saved game${n === 1 ? "" : "s"} as a new profile on this device?`))) return;
  const p = profiles.createProfile(name, icon, color);
  try {
    await matches.loadInto(profiles.dbName(p.id), {
      games: file.data.games, reviews: file.data.reviews ?? {}, puzzles: file.data.puzzles ?? [],
    });
    profiles.importSettings(file.settings ?? {}, p.id);
    profiles.updateProfile({ name }, p.id);
  } catch {
    await profiles.deleteProfile(p.id).catch(() => undefined);
    return toast("Couldn't restore that backup.", 4000);
  }
  leaveOnlineQuietly();
  profiles.switchTo(p.id);
}

renderProfileChip();

// ----- Online rematch: same friend, same settings, colours swapped -----
function canRematch() {
  const s = onlineSession();
  return !!s && s.phase === "over" && !!link?.connected && !friendLeft && !rematchAsked;
}

function askRematch() {
  const s = onlineSession();
  if (!s) return;
  if (!link?.connected || friendLeft) return toast(`${s.online!.oppName} isn't connected any more. Host a new game from Play a friend.`, 5000);
  rematchAsked = true;
  netSend({ t: "rematch?" });
  toast(`Asked ${s.online!.oppName} for a rematch…`);
  renderGame();
}

async function answerRematch() {
  const s = onlineSession();
  if (!s || s.phase !== "over") return netSend({ t: "rematch!", ok: false });
  const you = colorName(s.aiColor); // you'd get your friend's colour
  const ok = await confirmBox(`${s.online!.oppName} wants a rematch. You'd play ${you}. Play again?`);
  netSend({ t: "rematch!", ok });
  if (ok && s.online!.role === "host") startRematch();
}

function startRematch() {
  const s = onlineSession();
  if (!s || !link) return;
  const o = s.online!;
  // The host takes the colour the friend had.
  const hostColor = s.aiColor;
  const ns = newOnlineSession(s.settings, hostColor, "host", o.code, o.token, o.oppName);
  netSend({ t: "start", v: PROTOCOL, name: myName, settings: s.settings, hostColor });
  beginOnline(ns);
}

// ----- Progress charts (profile page) -----
const shortRank = (v: number) => { const r = Math.round(v); return r >= 0 ? `${r + 1}d` : `${-r}k`; };
const shortDate = (t: number) => new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });

interface ChartPoint { t: number; v: number; label: string }

/**
 * A small single-series line chart as SVG: one line, round markers, light
 * gridlines, and a readout under it that shows the point you tap (the latest by
 * default). Games are spaced evenly; the dates of the first and last are shown.
 */
function lineChart(id: string, title: string, pts: ChartPoint[], yMin: number, yMax: number, ticks: number[], tickLabel: (v: number) => string) {
  const W = 300, H = 112, L = 34, R = 8, T = 8, B = 18;
  const x = (i: number) => L + (pts.length === 1 ? (W - L - R) / 2 : (i / (pts.length - 1)) * (W - L - R));
  const y = (v: number) => T + (1 - (v - yMin) / (yMax - yMin)) * (H - T - B);
  const grid = ticks.map((v) => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="ch-grid"/><text x="${L - 5}" y="${y(v)}" class="ch-ylab">${tickLabel(v)}</text>`).join("");
  const path = pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join("");
  const showDots = pts.length <= 40;
  const dots = pts.map((p, i) => `<g class="ch-pt" data-label="${escapeHtml(p.label)}">${showDots || i === pts.length - 1 ? `<circle cx="${x(i)}" cy="${y(p.v)}" r="3.2" class="ch-dot"/>` : ""}<circle cx="${x(i)}" cy="${y(p.v)}" r="9" class="ch-hit"><title>${escapeHtml(p.label)}</title></circle></g>`).join("");
  const dates = `<text x="${L}" y="${H - 4}" class="ch-xlab" text-anchor="start">${shortDate(pts[0].t)}</text>`
    + (pts.length > 1 ? `<text x="${W - R}" y="${H - 4}" class="ch-xlab" text-anchor="end">${shortDate(pts[pts.length - 1].t)}</text>` : "");
  return `<div class="chart"><p class="ch-title">${title}</p>`
    + `<svg viewBox="0 0 ${W} ${H}" class="ch-svg" role="img" aria-label="${escapeHtml(title)}">${grid}<path d="${path}" class="ch-line"/>${dots}${dates}</svg>`
    + `<p class="ch-readout" id="${id}">${escapeHtml(pts[pts.length - 1].label)}</p></div>`;
}

function progressCharts(sg: StatGame[]): string {
  const out: string[] = [];
  // Estimated rank after each game against the computer (from 5 games on).
  const ai = sg.filter((g) => !g.opponent && !g.local && g.winner !== null && g.level !== LOCAL).sort((a, b) => a.date - b.date);
  const rankPts: ChartPoint[] = [];
  for (let i = 4; i < ai.length; i++) {
    const est = estimateRank(ai.slice(0, i + 1));
    if (est) rankPts.push({ t: ai[i].date, v: est.value, label: `After game ${i + 1} (${shortDate(ai[i].date)}): about ${est.label}` });
  }
  if (rankPts.length >= 2) {
    const vs = rankPts.map((p) => p.v);
    let lo = Math.floor(Math.min(...vs)) - 1, hi = Math.ceil(Math.max(...vs)) + 1;
    if (hi - lo < 4) { const mid = (hi + lo) / 2; lo = Math.floor(mid - 2); hi = Math.ceil(mid + 2); }
    const step = Math.max(1, Math.ceil((hi - lo) / 4));
    const ticks: number[] = [];
    for (let v = hi; v >= lo; v -= step) ticks.push(v);
    out.push(lineChart("ch-rank", "Estimated rank (higher is stronger)", rankPts, lo, hi, ticks, shortRank));
  }
  // Your accuracy in each reviewed game.
  const acc = sg.filter((g) => typeof g.accuracy === "number" && !g.local).sort((a, b) => a.date - b.date);
  if (acc.length >= 2) {
    out.push(lineChart("ch-acc", "Accuracy in reviewed games", acc.map((g, i) => ({ t: g.date, v: g.accuracy!, label: `Game ${i + 1} (${shortDate(g.date)}): ${g.accuracy}%` })), 0, 100, [100, 50, 0], (v) => `${v}%`));
  }
  if (!out.length) {
    return `<p class="note">Progress charts appear here once you've played 6 games against the computer or reviewed 2 games.</p>`;
  }
  return `<div class="charts">${out.join("")}</div>`;
}

function wireChartReadouts(root: HTMLElement) {
  for (const chart of root.querySelectorAll<HTMLElement>(".chart")) {
    const readout = chart.querySelector<HTMLElement>(".ch-readout")!;
    const show = (e: Event) => {
      const g = (e.target as Element).closest<SVGGElement>(".ch-pt");
      if (!g) return;
      readout.textContent = g.dataset.label ?? "";
      chart.querySelectorAll(".ch-pt.on").forEach((x) => x.classList.remove("on"));
      g.classList.add("on");
    };
    chart.addEventListener("pointerover", show);
    chart.addEventListener("click", show);
  }
}

booted = true;

// ---------- SGF files ----------
/** Hand a file to the person: the share sheet on phones, a download elsewhere. */
async function saveFile(blob: Blob, fname: string, title: string): Promise<void> {
  try {
    const f = new File([blob], fname, { type: blob.type });
    if (navigator.canShare?.({ files: [f] }) && navigator.share) {
      await navigator.share({ files: [f], title });
      return;
    }
  } catch (e) {
    if ((e as Error).name === "AbortError") return;
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = fname;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
  toast(`Saved ${fname}.`, 4000);
}

function sgfNames(g: HistoryGame): [string, string] {
  if (g.imported) return [g.blackName || "Black", g.whiteName || "White"];
  if (g.local) return ["Black", "White"];
  const me = profiles.activeProfile().name;
  const them = g.opponent ?? (findLevel(g.level).profile ? `KataGo (${levelName(g.level)})` : "KataGo (full strength)");
  return g.aiColor === WHITE ? [me, them] : [them, me];
}

async function exportSgf(g: HistoryGame) {
  let game: Game;
  try { game = new Game(g.settings, matches.decodeMoves(g.moves)); }
  catch { return toast("Couldn't read that game."); }
  const [blackName, whiteName] = sgfNames(g);
  const resultText = g.imported ? g.resultText
    : g.winner === null ? "0"
    : `${g.winner === BLACK ? "B" : "W"}+${g.reason === "resign" ? "R" : g.margin ?? ""}`;
  const d = new Date(g.date);
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const text = toSgf(game, { blackName, whiteName, resultText, date });
  const safe = (t: string) => t.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 20) || "player";
  await saveFile(new Blob([text], { type: "application/x-go-sgf" }), `${date}-${safe(blackName)}-vs-${safe(whiteName)}.sgf`, "Go game (SGF)");
}

async function importSgfFiles(files: File[]) {
  let added = 0;
  const problems: string[] = [];
  for (const f of files) {
    try {
      if (f.size > 2_000_000) throw new Error("file is too big");
      const sgf = fromSgf(await f.text());
      if (!sgf.moves.length) throw new Error("no moves");
      const r = parseResult(sgf.info.resultText);
      // SGF dates are calendar days ("2024-05-01"): read them as midday local time.
      const dm = /^(\d{4})-(\d{2})-(\d{2})/.exec(sgf.info.date ?? "");
      const date = dm ? new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), 12).getTime() : (f.lastModified || Date.now());
      await matches.addGame({
        date, settings: sgf.settings, aiColor: WHITE, level: LOCAL, imported: true,
        blackName: sgf.info.blackName?.slice(0, 40), whiteName: sgf.info.whiteName?.slice(0, 40),
        resultText: sgf.info.resultText?.slice(0, 20),
        winner: r ? r.winner : null, reason: r?.resign ? "resign" : "score", margin: r?.margin ?? null,
        moveCount: sgf.moves.length, moves: matches.encodeMoves(sgf.moves),
      }, keepGames);
      added++;
      if (sgf.warnings.length) problems.push(`${f.name}: ${sgf.warnings.join("; ")}`);
    } catch (e) {
      problems.push(`${f.name}: ${(e as Error).message}`);
    }
  }
  if (added) toast(`Loaded ${added} game${added === 1 ? "" : "s"}. Open one to review it.${problems.length ? ` (${problems.length} note${problems.length === 1 ? "" : "s"})` : ""}`, 5000);
  if (problems.length) console.warn("SGF import:", problems);
  if (!added) toast(`Couldn't load that file: ${problems[0]?.replace(/^[^:]*: /, "") ?? "unknown problem"}`, 6000);
  if (view === "history") void openHistory();
}
