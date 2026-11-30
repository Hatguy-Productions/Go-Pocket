# Go Pocket

Play Go against KataGo on an Android handheld, fully offline. Built for the
**Retroid Pocket 6**: landscape layout, the built-in controller, and KataGo
running on the device's graphics chip.

- Opponents from **20 kyu to 9 dan** that play like real people of that rank
  (KataGo's human-style network), plus **Full strength**.
- 9×9, 13×13 and 19×19; Chinese (default) or Japanese scoring; handicap and komi.
- Undo, pass, resign; dead stones are marked for you at the end (click/press to change).
- The tuned stone sound with all its sliders, and the board and stone styles.
- Your game is saved automatically; close the app and continue later.
- Works with touch or the controller.

This is a separate project from the PC version (`go-game`). It has no server, no
online play, history or puzzles; everything runs on the handheld.

## Controls

| In a game | |
|---|---|
| D-pad / left stick | Move the cursor |
| **A** | Place a stone (when scoring: mark a group dead/alive) |
| **B** | Undo your last move |
| **X** | Pass (when scoring: accept the score) |
| **Y** | When scoring: resume play |
| **Start** | Menu (resume, pass, undo, resign, new game, settings) |
| **Select** | Settings |

In menus, the D-pad moves between items, **A** selects, **B** goes back, and
left/right change options and sliders. If A and B feel swapped, turn on
**Settings → Controller → Swap A and B**. The keyboard works too (arrows,
Enter, Backspace, P to pass, M for the menu).

## Getting it onto the Pocket 6

The app is a web app that installs like a normal app and then works without
internet. It needs to be put on the web once, for free, on GitHub Pages. You
don't need to install anything on your PC.

1. **Make a GitHub account** at <https://github.com> (free) and sign in.
2. **Create a repository**: the **+** at the top right → *New repository*.
   Name it `go-pocket`, set it to **Public**, and click *Create repository*.
3. **Upload the project**: on the new repository's page, click
   *uploading an existing file*. Unzip `go-pocket.zip` on your PC, open the
   `go-pocket` folder, select **everything inside it** (including the
   `.github` folder) and drag it onto the page. Click *Commit changes*.
4. **Turn on Pages**: repository *Settings* → *Pages* → under *Build and
   deployment*, set **Source** to **GitHub Actions**.
5. **Wait for the build**: open the *Actions* tab. "Build and publish" runs for
   about two minutes. When it shows a green tick, click it; the link to your
   app is shown under *deploy*. It looks like
   `https://YOUR-NAME.github.io/go-pocket/`.
   (If it ran before you turned on Pages and failed, click *Re-run all jobs*.)
6. **On the Pocket 6** (on Wi-Fi): open that link in **Chrome**.
   - Pick a level and press **Start game**. The first time, it offers to
     download the human-style network (99 MB). Say yes and wait for it to finish.
   - Optional: *Settings → Computer opponent* to also download the
     full-strength network (96 MB) for the Full strength level.
   - Chrome menu (⋮) → **Add to Home screen** / **Install app**. Open Go Pocket
     from its new icon: it runs fullscreen and works offline from now on.

The badge on the home screen shows what's running: **KataGo · GPU** (fastest),
**KataGo · CPU**, or **Built-in AI** if KataGo couldn't start (Settings shows
why).

### Updating

Upload the changed files to the repository the same way. The app rebuilds
automatically, and the Pocket 6 picks up the new version the next time you open
it while online. Your saved game, settings and downloaded networks are kept.

## Trying it on your PC first (optional)

With Node.js installed: open a terminal in the `go-pocket` folder and run
`npm install`, then `npm run dev`, and open the address it prints in Chrome.

## How it works

- **KataGo in the browser.** The engine is the open-source browser KataGo from
  [web-katrain](https://github.com/Sir-Teo/web-katrain) (MIT licence, copied
  unchanged into `src/katrain/`, see `src/katrain/LICENSE`). It runs KataGo
  networks with TensorFlow.js on the GPU (WebGPU) or, failing that, the CPU
  (WebAssembly).
- **Human-style levels.** For each move, KataGo runs a small search with the
  built-in 3.8 MB network and asks the human-style network what a player of the
  chosen rank would play. It then picks a move the same way KataGo's own human-bot
  configuration does (`humanSLChosenMoveProp = 1`, temperature 0.85 → 0.7).
- **Full strength.** A 600-visit search with the 96 MB full-strength network.
- **Networks.** Downloaded once from KataGo's official sources and kept in the
  browser's storage on the device. Delete or re-download them in Settings.
- **Fallback.** If KataGo can't run, the small built-in AI plays instead so the
  app always works.
- The computer always takes at least 3 seconds per move.

## Project layout

```
index.html              the page
src/client/             app (main.ts), controller (gamepad.ts), AI glue (engine.ts),
                        network downloads (networks.ts), sound, styles, built-in AI
src/ai/katago.ts        connects the app to the KataGo engine
src/katrain/            KataGo browser engine from web-katrain (MIT)
src/shared/             Go rules and SGF
public/                 icons, manifest, service worker, bundled small network
.github/workflows/      builds and publishes to GitHub Pages
tools/dev-server.mjs    test server used during development without npm
```

## Credits

KataGo and its networks: David J Wu (lightvector) and contributors.
Browser engine: web-katrain by Sir-Teo and contributors (MIT).
