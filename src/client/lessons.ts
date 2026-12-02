// Beginner lessons: short steps, each with a board and (usually) a task.
// Positions are drawn as text so they're easy to read and check:
//   X black stone, O white stone, . empty,
//   * a correct answer (shown as empty), + a highlighted point (shown as a mark).
import { Game, BLACK, WHITE, EMPTY } from "../shared/go.js";

export type Goal =
  /** Show the board and text only. */
  | { kind: "info" }
  /** Capture at least one stone with one move. */
  | { kind: "capture" }
  /** Play one of the * points. */
  | { kind: "point" }
  /** Give the stone at `target` at least two liberties (White answers by capturing if you don't). */
  | { kind: "save"; target: [number, number] }
  /** Try to play on a + point and see that it's not allowed. */
  | { kind: "illegal" }
  /** Capture the White stones at `target`, however long it takes; White keeps trying to escape. */
  | { kind: "chase"; target: [number, number] };

export interface Step {
  text: string;
  board: string[];
  goal: Goal;
  /** Shown when the task is done. */
  success?: string;
}

export interface Lesson { id: string; title: string; blurb: string; steps: Step[] }

export interface Parsed {
  game: Game;
  answers: [number, number][];
  marks: [number, number][];
}

export function parseBoard(rows: string[]): Parsed {
  const grid = rows.map((r) => r.replace(/\s+/g, ""));
  const n = grid.length;
  if (n !== 9 || grid.some((r) => r.length !== n)) throw new Error("Lesson boards must be 9×9");
  const black: [number, number][] = [], white: [number, number][] = [];
  const answers: [number, number][] = [], marks: [number, number][] = [];
  grid.forEach((row, y) => [...row].forEach((ch, x) => {
    if (ch === "X") black.push([x, y]);
    else if (ch === "O") white.push([x, y]);
    else if (ch === "*") answers.push([x, y]);
    else if (ch === "+") marks.push([x, y]);
    else if (ch !== ".") throw new Error(`Unknown board character "${ch}"`);
  }));
  return { game: Game.fromStones({ size: 9, rules: "chinese" }, black, white, BLACK), answers, marks };
}

const has = (pts: [number, number][], x: number, y: number) => pts.some(([a, b]) => a === x && b === y);

export type Outcome =
  | { status: "illegal"; error: string }
  /** The task is done. */
  | { status: "done"; captured: number; reply?: [number, number]; replyCaptured?: number }
  /** Wrong; `reply` is White's punishing move, if any. */
  | { status: "wrong"; message: string; captured: number; reply?: [number, number]; replyCaptured?: number }
  /** Keep going (chase): White replied. */
  | { status: "continue"; captured: number; reply?: [number, number]; replyCaptured?: number };

function libertiesAt(g: Game, x: number, y: number) {
  const p = g.idx(x, y);
  return g.board[p] === EMPTY ? 0 : g.group(p).liberties.size;
}

/** White's escape move in a chase: capture an attacker in atari, else extend where it gets the most liberties. */
export function escapeMove(g: Game, target: number): [number, number] | null {
  const grp = g.group(target);
  if (!grp.stones.length) return null;
  // Capture a Black stone that's next to the group and in atari.
  for (const s of grp.stones) for (const nb of g.neighbors(s)) {
    if (g.board[nb] !== BLACK) continue;
    const bg = g.group(nb);
    if (bg.liberties.size === 1) {
      const [lp] = [...bg.liberties];
      const [x, y] = g.xy(lp);
      if (g.isLegal(x, y, WHITE)) return [x, y];
    }
  }
  let best: [number, number] | null = null, bestLibs = -1;
  for (const lp of grp.liberties) {
    const [x, y] = g.xy(lp);
    const r = g.tryPlay(x, y, WHITE);
    if (!r.ok) continue;
    const libs = g.group(lp, r.board).liberties.size;
    if (libs > bestLibs) { bestLibs = libs; best = [x, y]; }
  }
  return best;
}

/** Play the learner's move (Black) and judge it. Mutates `g`. */
export function judge(step: Step, parsed: Parsed, g: Game, x: number, y: number): Outcome {
  const goal = step.goal;
  if (goal.kind === "illegal") {
    if (!has(parsed.marks, x, y)) return { status: "wrong", message: "Try the marked point.", captured: 0 };
    const r = g.tryPlay(x, y, BLACK);
    return r.ok ? { status: "wrong", message: "Hmm, that was allowed.", captured: 0 } : { status: "done", captured: 0 };
  }
  const r = g.play(x, y, BLACK);
  if (!r.ok) return { status: "illegal", error: r.error };
  const captured = r.captured.length;

  if (goal.kind === "capture") {
    if (captured) return { status: "done", captured };
    return { status: "wrong", message: "That doesn't capture anything. Look for a White stone with only one liberty left.", captured };
  }
  if (goal.kind === "point") {
    if (has(parsed.answers, x, y)) return { status: "done", captured };
    return { status: "wrong", message: "Not that one. Try again.", captured };
  }
  if (goal.kind === "save") {
    const [tx, ty] = goal.target;
    if (libertiesAt(g, tx, ty) >= 2) return { status: "done", captured };
    // Still in atari: White captures (it's White's turn now).
    const [cap] = [...g.group(g.idx(tx, ty)).liberties];
    if (cap !== undefined) {
      const [cx, cy] = g.xy(cap);
      const rr = g.play(cx, cy, WHITE);
      if (rr.ok) return { status: "wrong", message: "Your stone still has only one liberty, so White captures it.", captured, reply: [cx, cy], replyCaptured: rr.captured.length };
    }
    return { status: "wrong", message: "Your stone still has only one liberty.", captured };
  }
  if (goal.kind === "chase") {
    // Stones don't move, so the first chased stone identifies the group until it's captured.
    const chased = g.idx(goal.target[0], goal.target[1]);
    if (g.board[chased] !== WHITE) return { status: "done", captured };
    const grp = g.group(chased);
    const near = grp.stones.some((s) => { const [a, b] = g.xy(s); return Math.abs(a - x) + Math.abs(b - y) <= 2; });
    if (!near) return { status: "wrong", message: "Stay on the chase: that's too far from the White stones. Try again.", captured };
    if (grp.liberties.size >= 2 && !isNet(g, chased)) {
      return { status: "wrong", message: "White can run out from there. Try again.", captured };
    }
    const reply = escapeMove(g, chased);
    if (!reply) {
      // White has no way out; it waits for you to finish the capture.
      g.pass(WHITE);
      return { status: "continue", captured };
    }
    const rr = g.play(reply[0], reply[1], WHITE);
    if (!rr.ok) return { status: "done", captured };
    if (g.group(chased).liberties.size >= 3) return { status: "wrong", message: "White got out with three liberties. Try again.", captured, reply, replyCaptured: rr.captured.length };
    return { status: "continue", captured, reply, replyCaptured: rr.captured.length };
  }
  return { status: "done", captured };
}

/**
 * A net (geta): White has two liberties, but every way of extending still leaves
 * it with at most two, so Black can keep up the attack.
 */
function isNet(g: Game, chased: number): boolean {
  const grp = g.group(chased);
  if (grp.liberties.size !== 2) return false;
  for (const lp of grp.liberties) {
    const [x, y] = g.xy(lp);
    const r = g.tryPlay(x, y, WHITE);
    if (!r.ok) continue;
    if (g.group(lp, r.board).liberties.size >= 3) return false;
  }
  return true;
}

// ---------- The lessons ----------
// Coordinates in goals are [x, y] from the top-left corner (0-8).

export const LESSONS: Lesson[] = [
  {
    id: "liberties", title: "1. Liberties and capturing", blurb: "How stones breathe, and how to take them off the board.",
    steps: [
      {
        text: "Stones go on the points where lines cross. The empty points right next to a stone (up, down, left, right) are its liberties. This White stone has four, marked.",
        goal: { kind: "info" },
        board: [
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . + . . . .",
          ". . . + O + . . .",
          ". . . . + . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
        ],
      },
      {
        text: "When you fill a stone's last liberty, you capture it. White has one liberty left. Capture it.",
        goal: { kind: "capture" },
        success: "Captured! A captured stone comes off the board.",
        board: [
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . X . . . .",
          ". . . X O X . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
        ],
      },
      {
        text: "On the edge a stone has fewer liberties, which makes it easier to capture. Capture the White stone.",
        goal: { kind: "capture" },
        success: "Right. Edge stones have 3 liberties, corner stones only 2.",
        board: [
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . X . . . . .",
          ". . X O . . . . .",
        ],
      },
      {
        text: "Stones touching along a line form a group and share their liberties. These two White stones have one liberty left together. Capture both.",
        goal: { kind: "capture" },
        success: "Two at once! A group lives or dies together.",
        board: [
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . X X . . . .",
          ". . X O O X . . .",
          ". . . X . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
        ],
      },
    ],
  },
  {
    id: "atari", title: "2. Atari: saving your stones", blurb: "What to do when your stone is about to be captured.",
    steps: [
      {
        text: "A stone or group with only one liberty left is in atari: it can be captured on the next move. Your stone is in atari. Save it by giving it more liberties.",
        goal: { kind: "save", target: [4, 4] },
        success: "Saved. Extending gave your stones three liberties.",
        board: [
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . O . . . .",
          ". . . O X O . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
        ],
      },
      {
        text: "Your stone is in atari again, but this time running away doesn't work: look where it would go. One White stone next to yours is also in atari. Save your stone.",
        goal: { kind: "save", target: [4, 4] },
        success: "Capturing a stone next to yours is often the best way to escape.",
        board: [
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . O X . . .",
          ". . . O X O X . .",
          ". . . O . . . . .",
          ". . . . O . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
        ],
      },
    ],
  },
  {
    id: "illegal", title: "3. Moves you can't play, and ko", blurb: "Suicide, the exception, and the ko rule.",
    steps: [
      {
        text: "You can't play where your stone would have no liberties, unless it captures. Try the marked point.",
        goal: { kind: "illegal" },
        success: "Not allowed: that would be suicide.",
        board: [
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . O . . . .",
          ". . . O + O . . .",
          ". . . . O . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
        ],
      },
      {
        text: "Same shape, but now the White stone at the top is in atari. Playing in the middle captures it, so it's allowed. Capture it.",
        goal: { kind: "capture" },
        success: "Captures happen first, so your stone gets a liberty and stays.",
        board: [
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . X . . . .",
          ". . . X O X . . .",
          ". . . O . O . . .",
          ". . . . O . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
        ],
      },
      {
        text: "This shape is a ko. Capture the White stone.",
        goal: { kind: "capture" },
        success: "That's a ko. White would like to capture straight back, but that would repeat the position forever, so the ko rule says White must play somewhere else first. That move elsewhere is called a ko threat.",
        board: [
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . X O . . . .",
          ". . X O . O . . .",
          ". . . X O . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
        ],
      },
    ],
  },
  {
    id: "ladder", title: "4. Ladders", blurb: "Chase a stone across the board with ataris.",
    steps: [
      {
        text: "A ladder is a chase: you keep White in atari until it hits the edge. Put White in atari from the side that drives it toward your other stones, then keep going. If White ever gets three liberties, it escapes.",
        goal: { kind: "chase", target: [4, 4] },
        success: "Caught! Before starting a ladder, check its path: a White stone in the way (a ladder breaker) lets White escape.",
        board: [
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . X . . . .",
          ". . . X O . . . .",
          ". . . . . X . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
        ],
      },
    ],
  },
  {
    id: "net", title: "5. Nets", blurb: "Catch a stone without chasing it.",
    steps: [
      {
        text: "Sometimes atari just pushes White out. A net (geta) is a loose move that blocks every way out at once. Here a ladder fails because of the White stone at the bottom. White has two liberties: find the move that traps it.",
        goal: { kind: "chase", target: [4, 4] },
        success: "Netted. However White runs, it stays trapped.",
        board: [
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . X X . . .",
          ". . . X O . . . .",
          ". . . X . . . . .",
          ". . . . . . . . .",
          ". . . . . . O . .",
          ". . . . . . . . .",
        ],
      },
    ],
  },
  {
    id: "eyes", title: "6. Eyes: life and death", blurb: "Why some groups can never be captured.",
    steps: [
      {
        text: "An eye is an empty point surrounded by your own stones. White can't play inside one eye unless it captures. A group with two separate eyes can never be captured: it's alive. This Black group is alive.",
        goal: { kind: "info" },
        board: [
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          "O O O O O O O . .",
          "O X X X X X O . .",
          "O X + X + X O . .",
          "O X X X X X O . .",
        ],
      },
      {
        text: "Your group has room for three eye points in a row. Play the one move that makes two eyes.",
        goal: { kind: "point" },
        success: "Alive! The middle point is the vital point: it splits the space into two eyes.",
        board: [
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          "O O O O O O O . .",
          "O X X X X X O . .",
          "O X . * . X O . .",
        ],
      },
      {
        text: "Now it's White's group. Same shape, same vital point. Kill it.",
        goal: { kind: "point" },
        success: "Dead. White can only make one eye now. In the same shape, whoever plays the vital point first decides life or death.",
        board: [
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          ". . . . . . . . .",
          "X X X X X X X . .",
          "X O O O O O X . .",
          "X O . * . O X . .",
        ],
      },
    ],
  },
  {
    id: "counting", title: "7. Ending and counting", blurb: "How a game finishes and who wins.",
    steps: [
      {
        text: "The game ends when both players pass. With Chinese rules (Go Pocket's default) you score your stones plus the empty points you surround. Black: 9 stones + 36 points = 45. White: 9 + 27 = 36, plus 7.5 komi for going second = 43.5. Black wins by 1.5.",
        goal: { kind: "info" },
        board: [
          ". . . . X O . . .",
          ". . . . X O . . .",
          ". . . . X O . . .",
          ". . . . X O . . .",
          ". . . . X O . . .",
          ". . . . X O . . .",
          ". . . . X O . . .",
          ". . . . X O . . .",
          ". . . . X O . . .",
        ],
      },
      {
        text: "Here Black's wall has a gap. If you pass now, White can push in and ruin your territory. Close the border before passing.",
        goal: { kind: "point" },
        success: "Closed. Always check your borders before you pass.",
        board: [
          ". . . . X O . . .",
          ". . . . X O . . .",
          ". . . . X O . . .",
          ". . . . X O . . .",
          ". . . . * O . . .",
          ". . . . X O . . .",
          ". . . . X O . . .",
          ". . . . X O . . .",
          ". . . . X O . . .",
        ],
      },
    ],
  },
];

