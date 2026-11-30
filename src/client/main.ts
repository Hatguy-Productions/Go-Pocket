// Go Pocket: play Go against KataGo on the device, with touch or a controller.
import {
  Game, GameSettings, Move, Color, BLACK, WHITE, EMPTY, other, colorName, defaultKomi,
  normalizeSettings, GameResult, ScoreResult, Rules, coordName,
} from "../shared/go.js";
import {
  playStone, unlockAudio, isMuted, setMuted,
  getSoundSettings, setSoundSettings, resetSoundSettings, SoundSettings, DEFAULT_SOUND,
} from "./sound.js";
import { BOARD_STYLES, STONE_STYLES, getStyle, setStyle, applyStyle, stoneDefs, drawStone } from "./styles.js";
import { AiEngine, SimpleEngine, AI_LEVELS, DEFAULT_LEVEL, findLevel } from "./engine.js";
import { NETWORKS, NetworkId, isDownloaded, downloadNetwork, deleteNetwork, networkUrl, storageEstimate } from "./networks.js";
import { startInput, PadButton, getSwapAB, setSwapAB, padBackJustPressed } from "./gamepad.js";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const SVG_NS = "http://www.w3.org/2000/svg";
/** The computer never replies sooner than this. */
const AI_MIN_THINK_MS = 3000;

// ---------- Storage ----------
const store = {
  get<T>(k: string): T | null { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : null; } catch { return null; } },
  set(k: string, v: unknown) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } },
  del(k: string) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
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
}
interface Prefs { level: string; size: number; color: "black" | "white" | "random"; handicap: number; rules: Rules; komi: number | null }

let session: Session | null = store.get<Session>("pocket.game");
let game = new Game({ size: (session?.settings.size ?? 19) as 9 | 13 | 19 });
let prefs: Prefs = { level: DEFAULT_LEVEL, size: 19, color: "black", handicap: 0, rules: "chinese", komi: null, ...(store.get<Prefs>("pocket.prefs") || {}) };
type View = "home" | "game" | "settings";
let view: View = "home";
let settingsReturn: View = "home";
let engine: AiEngine = new SimpleEngine("Starting…");
let katago: (AiEngine & { setUrls(u: unknown): void }) | null = null;
let thinking = false;
let aiRequest = 0;
let cursor: [number, number] = [9, 9];
let usingPad = false;
let hover: [number, number] | null = null;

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
  for (const id of ["home", "game", "settings"]) $(id).hidden = id !== v;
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

// ---------- Board ----------
const boardEl = $("board");

function starPoints(n: number): [number, number][] {
  if (n === 9) return [[2, 2], [6, 2], [2, 6], [6, 6], [4, 4]];
  const e = 3, m = (n - 1) / 2, h = n - 4;
  if (n === 13) return [[e, e], [h, e], [e, h], [h, h], [m, m]];
  return [e, m, h].flatMap((x) => [e, m, h].map((y) => [x, y] as [number, number]));
}

function renderBoard() {
  const g = game;
  const n = g.size;
  const root = svg("svg", { viewBox: `-1 -1 ${n + 1} ${n + 1}`, role: "img" });
  stoneDefs(svg("defs", {}, root));
  svg("rect", { x: -1, y: -1, width: n + 1, height: n + 1, rx: 0.25, class: "b-wood" }, root);
  for (let i = 0; i < n; i++) {
    svg("line", { x1: 0, y1: i, x2: n - 1, y2: i, class: "b-line" }, root);
    svg("line", { x1: i, y1: 0, x2: i, y2: n - 1, class: "b-line" }, root);
  }
  for (const [x, y] of starPoints(n)) svg("circle", { cx: x, cy: y, r: n === 19 ? 0.1 : 0.09, class: "b-star" }, root);
  const letters = "ABCDEFGHJKLMNOPQRST";
  for (let i = 0; i < n; i++) {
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
  const last = g.moves[g.moves.length - 1];
  if (last && last.type === "play" && g.at(last.x, last.y) !== EMPTY) {
    svg("circle", { cx: last.x, cy: last.y, r: 0.22, class: "b-last", stroke: g.at(last.x, last.y) === BLACK ? "#fff" : "#000" }, root);
  }
  // Ghost stone (mouse hover or controller cursor) and the controller cursor box.
  const target = usingPad ? cursor : hover;
  if (inGame && target && canPlayAt(target[0], target[1])) {
    svg("circle", { cx: target[0], cy: target[1], r: 0.45, class: "b-ghost", fill: g.toMove === BLACK ? "#000" : "#fff" }, root);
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

// ---------- Game flow ----------
const humanColor = () => other(session!.aiColor);
const myTurn = () => !!session && session.phase === "playing" && !thinking && game.toMove === humanColor();
function canPlayAt(x: number, y: number) { return myTurn() && game.isLegal(x, y); }

function onPoint(x: number, y: number) {
  if (!session || view !== "game" || topOverlay()) return;
  if (session.phase === "scoring") {
    if (game.at(x, y) === EMPTY) return;
    session.dead = [...game.toggleDead(new Set(session.dead), x, y)];
    saveSession();
    return render();
  }
  if (session.phase !== "playing") return;
  if (!myTurn()) return toast(thinking ? "The computer is thinking…" : "Not your turn");
  const r = game.play(x, y);
  if (!r.ok) return toast(r.error);
  playStone(r.captured.length);
  afterMove();
}

function afterMove() {
  const s = session!;
  s.moves = game.moves.slice();
  if (game.bothPassed) void enterScoring();
  saveSession();
  render();
  void maybeAiMove();
}

async function maybeAiMove() {
  const s = session;
  if (!s || s.phase !== "playing" || game.toMove !== s.aiColor) return;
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
    saveSession();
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
  if (usingPad) cursor = firstStone() ?? cursor;
  const id = ++aiRequest;
  try {
    const dead = await engine.deadStones(game);
    if (id !== aiRequest || session !== s || s.phase !== "scoring") return;
    s.dead = dead;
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
  if (!(await confirmBox("Resign this game?"))) return;
  aiRequest++;
  thinking = false;
  s.result = { winner: s.aiColor, reason: "resign" };
  s.phase = "over";
  saveSession();
  render();
}

function acceptScore() {
  const s = session;
  if (!s || s.phase !== "scoring") return;
  const score = game.score(new Set(s.dead));
  s.result = { winner: score.winner, reason: "score", score };
  s.phase = "over";
  saveSession();
  render();
  if (usingPad) focusFirst($("over"));
}

function resumePlay() {
  const s = session;
  if (!s || s.phase !== "scoring") return;
  aiRequest++;
  s.phase = "playing";
  s.dead = [];
  game.consecutivePasses = 0;
  saveSession();
  render();
  void maybeAiMove();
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
  if (!engine.levelAvailable(p.level) && engine.kind === "katago") {
    return askDownloadFor(p.level);
  }
  aiRequest++;
  thinking = false;
  session = { settings, moves: [], phase: "playing", dead: [], result: null, aiColor: other(human), level: p.level };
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
  show("game");
  void maybeAiMove();
}

// ---------- Rendering the panel ----------
function render() {
  renderBoard();
  if (view === "home") renderHome();
  else if (view === "game") renderGame();
  else if (view === "settings") renderSettings();
}

interface CyclerDef { label: string; values: { v: string | number; label: string }[]; get(): string | number; set(v: string | number): void }
const CYCLERS: Record<string, () => CyclerDef> = {
  level: () => ({
    label: "Opponent",
    values: AI_LEVELS.map((l) => ({ v: l.id, label: l.label })),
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
}

function renderHome() {
  $("continue").hidden = !(session && session.phase !== "over" && session.moves.length > 0);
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
  const level = findLevel(prefs.level);
  const note = $("level-note");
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
  const levelLabel = findLevel(s.level).label.replace(/ · /, " ");
  for (const c of [BLACK, WHITE] as Color[]) {
    const el = $(c === BLACK ? "p-black" : "p-white");
    el.querySelector(".pname")!.textContent = c === s.aiColor ? `Computer (${levelLabel})` : "You";
    el.querySelector(".caps")!.textContent = `${game.captures[c]} cap.`;
    el.classList.toggle("turn", s.phase === "playing" && game.toMove === c);
  }
  const st = $("status");
  st.classList.toggle("thinking", thinking);
  st.textContent = statusText();
  const last = game.moves[game.moves.length - 1];
  $("last-move").textContent = last
    ? `Move ${game.moves.length}: ${colorName(last.color)} ${last.type === "pass" ? "passed" : coordName(last.x, last.y, game.size)}`
    : `${game.size}×${game.size} · ${s.settings.rules === "chinese" ? "Chinese" : "Japanese"} rules · komi ${s.settings.komi}`;

  $("scoring").hidden = s.phase !== "scoring";
  if (s.phase === "scoring") renderScoreTable(game.score(new Set(s.dead)));
  $("over").hidden = s.phase !== "over";
  $("controls").hidden = s.phase !== "playing";
  $<HTMLButtonElement>("pass").disabled = !myTurn();
  $<HTMLButtonElement>("undo").disabled = thinking || !game.moves.some((m) => m.color === humanColor());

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
  // Engine and networks
  const st = engine.status();
  $("engine-status").textContent = st.message;
  void renderNetworks();
  // Controller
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
    const across = dir === "left" || dir === "right" ? Math.abs(dy) : Math.abs(dx);
    if (along <= 2) continue;
    const score = along + across * 2.5;
    if (score < bestScore) { bestScore = score; best = el; }
  }
  if (best) { best.focus({ preventScroll: true }); best.scrollIntoView({ block: "nearest" }); }
}

function onPad(b: PadButton, repeat: boolean) {
  if (!usingPad) {
    setPadMode(true);
    // Coming from touch: give menus a focused item so the first press does something visible.
    if ((topOverlay() || view !== "game") && !navItems(activeRoot()).includes(document.activeElement as HTMLElement)) {
      focusFirst(activeRoot());
      if (b === "up" || b === "down" || b === "left" || b === "right") return;
    }
  }
  unlockAudio();
  const overlay = topOverlay();
  const el = document.activeElement as HTMLElement | null;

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
  if (view === "game" && session?.phase === "over") return show("home");
}

function openMenu() {
  if (view !== "game" || !session) return;
  $<HTMLButtonElement>("m-pass").disabled = !myTurn();
  $<HTMLButtonElement>("m-undo").disabled = thinking || !game.moves.some((m) => m.color === humanColor());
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
  if (topOverlay() || view === "settings" || (view === "game" && session?.phase === "over")) goBack();
  else if (view === "game") openMenu();
});

// ---------- Wiring ----------
$("continue").onclick = continueGame;
$("start").onclick = () => startGame();
$("open-settings").onclick = openSettings;
$("settings-back").onclick = closeSettings;
$("pass").onclick = doPass;
$("undo").onclick = doUndo;
$("menu-btn").onclick = openMenu;
$("accept").onclick = acceptScore;
$("resume").onclick = resumePlay;
$("rematch").onclick = () => startGame();
$("to-home").onclick = () => show("home");
$("m-resume").onclick = closeMenu;
$("m-pass").onclick = () => { closeMenu(); doPass(); };
$("m-undo").onclick = () => { closeMenu(); doUndo(); };
$("m-resign").onclick = () => { closeMenu(); void doResign(); };
$("m-new").onclick = async () => {
  closeMenu();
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
$("sound-toggle").onclick = () => { setMuted(!isMuted()); renderSettings(); if (!isMuted()) playStone(); };
$("snd-test").onclick = () => { unlockAudio(); playStone(); setTimeout(() => playStone(2), 700); };
$("snd-reset").onclick = () => { resetSoundSettings(); renderSliders(); playStone(); };
for (const el of document.querySelectorAll<HTMLElement>(".cycler")) {
  el.addEventListener("click", () => cycle(el.dataset.key!, 1));
}
document.addEventListener("pointerdown", (e) => { if ((e as PointerEvent).pointerType !== "mouse" || e.isTrusted) setPadMode(false); unlockAudio(); });

startInput(onPad, (name) => { if (name) toast("Controller connected"); });

// ---------- Offline support ----------
if ("serviceWorker" in navigator && location.protocol !== "file:") {
  navigator.serviceWorker.register(new URL("sw.js", document.baseURI)).catch((e) => console.warn("Service worker:", e));
}

// ---------- Boot ----------
applyStyle();
if (session && session.phase !== "over" && session.moves.length) game = new Game({ size: session.settings.size });
else game = new Game({ size: prefs.size as 9 | 13 | 19 });
show("home");
void setupEngine();
