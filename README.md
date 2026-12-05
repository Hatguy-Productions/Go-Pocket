# Go Pocket

**Play Go against KataGo anywhere, even offline.** Go Pocket is a free Go (Weiqi / Baduk) app that runs in your browser and installs like a normal app on phones, tablets, handheld consoles and computers. The computer opponent is [KataGo](https://github.com/lightvector/KataGo), one of the strongest Go programs, running right on your device. Its levels play like real people of each rank, from beginner to dan.

**▶ Play now: <https://hatguy-productions.github.io/go-pocket/>**

It was designed for Android gaming handhelds with a built-in controller, such as the Retroid Pocket, and works just as well with touch, a mouse or a keyboard.

## Features

**Play**
- Against the computer, from **20 kyu to 9 dan** (it plays like a human of that rank) plus a **full-strength** level.
- Against a **friend online**: host a game and share a 5-character code or an invite link. No account needed.
- **Two players on one device**, passing it back and forth.
- 9×9, 13×13 and 19×19 boards, Chinese (area) or Japanese (territory) scoring, handicap stones and komi.
- Undo, pass, resign, and automatic dead-stone marking at the end of the game.

**Learn and improve**
- **Lessons** for beginners: liberties and capturing, atari, ko, ladders, nets, life and death (eyes), and counting.
- **Game review** with KataGo: who was ahead at each move, your mistakes, better moves and what they lead to, territory, move numbers, and an **accuracy** score for both players.
- **Puzzles made from your own mistakes**, brought back over time (spaced repetition) until you've mastered them.
- **Profile** with an **estimated rank**, records against each level and each friend, and charts of your rank and accuracy over time.

**Your games**
- **Match history** of finished games, each ready to review.
- **SGF export and import**: save games to share or open in other Go software, and load other games (pro games, for example) to review.
- **Several profiles** on one device, each with its own games, progress and settings, plus **backup and restore** to a file.

**Comfort**
- Full **controller** support, plus touch, mouse and keyboard.
- Board and stone styles, a natural stone sound with adjustable settings, and optional **rumble**.
- Works **offline** once installed (online play needs internet, of course).

## Getting started

1. Open **<https://hatguy-productions.github.io/go-pocket/>** in **Chrome** (or another modern browser).
2. Install it to get a home-screen icon and full-screen play:
   - **Android:** Chrome menu (⋮) → *Add to Home screen* / *Install app*.
   - **iPhone/iPad:** Share → *Add to Home Screen*.
   - **Computer:** the install icon in Chrome's address bar.
3. Pick an opponent and board size on the home screen, and press **Start game**.
   - The first time, Go Pocket offers to download KataGo's **human-style network** (about 99 MB), which the ranked levels use. The **full-strength network** (about 96 MB) is an optional extra download under *Settings*. Both are downloaded once and kept on the device.
   - Until then, a small built-in network is used, so you can play straight away.
4. New to Go? Start with **Lessons** on the home screen.

The badge at the top of the home screen shows how KataGo is running: **GPU** (fastest), **CPU**, or **Built-in AI** if KataGo can't run on the device. *Settings* explains why.

### Playing a friend online

1. Both players open Go Pocket and choose **Play a friend**.
2. One player picks **Host a game** and shares the code (or **Share invite** for a link).
3. The other picks **Join a game** and enters the code.

The game uses the host's board size, rules and colour settings. After the game, **Rematch** starts another with colours swapped. If someone's connection drops, **Continue** on the home screen rejoins the game.

## Controls

| In a game | |
|---|---|
| D-pad / left stick | Move the cursor |
| **A** | Place a stone (when scoring: mark a group dead or alive) |
| **B** | Undo |
| **X** | Pass (when scoring: accept the score) |
| **Y** | When scoring: resume play |
| **Start** | Menu |
| **Select** | Settings |

| In game review | |
|---|---|
| Left / right | Previous / next move |
| Up / down | 10 moves back / forward |
| **L** / **R** | Previous / next mistake |
| **A** | Show KataGo's idea (the best continuation) |
| **Y** | Territory |
| **X** | Move numbers |
| **B** | Done |

In menus, the D-pad moves between items, **A** selects, **B** goes back, and left/right change options. If A and B feel swapped, turn on *Settings → Controller → Swap A and B*. On a keyboard, use the arrow keys, Enter and Backspace.

## Privacy

Everything (profiles, games, reviews, puzzles and settings) is stored only on your device. There are no accounts and no tracking.

For online games, a small matchmaking service introduces the two devices using the game code. When possible, the devices then talk to each other directly. The service doesn't keep names, moves or games, and game rooms are deleted after a day.

## For developers

Go Pocket is a TypeScript web app built with [Vite](https://vite.dev/), with no framework.

```bash
npm install
npm run dev      # development server; open the address it prints
npm run build    # production build into dist/
npm run check    # type-check
```

KataGo's larger networks aren't in the repository. The GitHub Actions workflow downloads them into `public/models/` during the build (see `.github/workflows/deploy.yml`). Without them, the app falls back to the bundled small network.

### How it works

- **KataGo in the browser.** The engine comes from [web-katrain](https://github.com/Sir-Teo/web-katrain), included unchanged in `src/katrain/`. It runs KataGo networks with TensorFlow.js, on the GPU through WebGPU or on the CPU through WebAssembly.
- **Human-like levels.** For each move, KataGo searches with a small network, then asks the human-style network what a player of the chosen rank would play. The move is chosen the same way as in KataGo's own human-style bot configuration.
- **Offline.** A service worker caches the app; downloaded networks are kept in the browser's storage.
- **Online play.** Devices find each other through a small Cloudflare Worker (`matchmaker/`), which uses one Durable Object per game code. Once introduced, they connect directly with WebRTC. If a direct connection isn't possible, game messages are relayed through the Worker.

### Project layout

```
index.html              the app's page
src/client/             the app: screens, game flow, controller, sound, styles,
                        lessons, puzzles, profiles, history, online play
src/ai/                 connects the app to the KataGo engine
src/katrain/            KataGo browser engine from web-katrain (MIT licence)
src/shared/             Go rules, scoring, SGF, review analysis, puzzles, stats
public/                 icons, web app manifest, service worker, small network
matchmaker/             Cloudflare Worker that introduces online players
.github/workflows/      builds the app and publishes it to GitHub Pages
```

### Running your own copy

1. Fork the repository and enable **GitHub Pages** with **GitHub Actions** as the source (*Settings → Pages*).
2. Online play needs your own matchmaker: deploy `matchmaker/` as a Cloudflare Worker (see `matchmaker/README.md`). Then set its address in `src/client/net.ts` and your site's address in `matchmaker/wrangler.toml` (`ALLOWED_ORIGINS`).

## Credits

- **KataGo** and its neural networks: David J. Wu (lightvector) and the KataGo contributors. See [KataGo](https://github.com/lightvector/KataGo) and [katagotraining.org](https://katagotraining.org/) for their licences.
- **Browser engine:** [web-katrain](https://github.com/Sir-Teo/web-katrain) by Sir-Teo and contributors (MIT licence, see `src/katrain/LICENSE`).
- **TensorFlow.js** by Google (Apache 2.0).
