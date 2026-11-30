// After a build, tell the service worker exactly which files make up the app,
// so it can save all of them for offline use the moment it installs.
// (Without this, files loaded before the service worker started were never saved,
// and the app couldn't start offline.)
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/** Files the app keeps itself (or doesn't need offline). */
const SKIP = [/^models\/(human|strong)\.bin\.gz$/, /^sw\.js$/, /\.map$/];

function listFiles(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p, base));
    else out.push(path.relative(base, p).split(path.sep).join("/"));
  }
  return out;
}

export function writePrecacheList(distDir) {
  const swPath = path.join(distDir, "sw.js");
  const files = listFiles(distDir).filter((f) => !SKIP.some((re) => re.test(f))).sort();
  const hash = crypto.createHash("sha256");
  for (const f of files) hash.update(f).update(fs.readFileSync(path.join(distDir, f)));
  const version = hash.digest("hex").slice(0, 12);
  const list = ["./", ...files.filter((f) => f !== "index.html")];
  const sw = fs.readFileSync(swPath, "utf8")
    .replace(/self\.__PRECACHE__ = \[\];/, `self.__PRECACHE__ = ${JSON.stringify(list)};`)
    .replace(/self\.__VERSION__ = "dev";/, `self.__VERSION__ = ${JSON.stringify(version)};`);
  if (!sw.includes(version)) throw new Error("precache: placeholders not found in sw.js");
  fs.writeFileSync(swPath, sw);
  return { files: list.length, version };
}

// Also usable from the command line: node tools/precache.mjs dist
if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  console.log(writePrecacheList(process.argv[2] || "dist"));
}
