// Test server for working without the npm packages: serves the tsc output in
// place of the Vite build. KataGo can't load this way (its packages are missing),
// so the app falls back to the built-in AI, which is enough to test everything else.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "..");
const port = Number(process.env.PORT || 8095);
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".webmanifest": "application/manifest+json", ".gz": "application/octet-stream" };
http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  let file;
  if (p === "/" || p === "/index.html") {
    const html = fs.readFileSync(path.join(root, "index.html"), "utf8").replace("/src/client/main.ts", "/dev-build/client/main.js");
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(html);
  }
  if (p.startsWith("/dev-build/") || p.startsWith("/src/")) file = path.join(root, p);
  else file = path.join(root, "public", p);
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end("not found"); }
  res.writeHead(200, { "content-type": types[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}).listen(port, () => console.log(`http://localhost:${port}`));
