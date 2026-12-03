# Go Pocket matchmaker

A small Cloudflare Worker that introduces two Go Pocket players. When two
devices use the same game code, it passes their connection details between
them so they can play directly. If a direct connection isn't possible, it passes
the (tiny) game messages along instead.

It runs on Cloudflare's free plan. Rooms are deleted after a day without use.

## Deploying (once)

1. In Cloudflare: **Workers & Pages → Create → Import a repository**.
2. Connect GitHub and pick the **go-pocket** repository.
3. Set the project name to **go-pocket-match** (it must match `name` in `wrangler.toml`).
4. Under build settings, set **Root directory** to `matchmaker`. Leave the deploy
   command as `npx wrangler deploy`.
5. Deploy. Cloudflare shows an address like `https://go-pocket-match.<you>.workers.dev`.
   Opening `/health` on it should show `{"ok":true,"version":1}`.

After that, Cloudflare redeploys it automatically whenever files in this folder change.

## Settings

`ALLOWED_ORIGINS` in `wrangler.toml` lists the web pages allowed to connect.
