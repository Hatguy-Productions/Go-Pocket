// KataGo networks: downloaded once (with progress), stored on the device in the
// browser's Cache Storage so the app works offline, and handed to the engine as
// local blob: URLs.

export type NetworkId = "small" | "human" | "strong";

export interface NetworkInfo {
  id: NetworkId;
  name: string;
  purpose: string;
  url: string;
  sizeMB: number;
  /** Shipped with the app; no download needed. */
  bundled: boolean;
}

export const NETWORKS: Record<NetworkId, NetworkInfo> = {
  small: {
    id: "small",
    name: "Small KataGo network",
    purpose: "Built in. Runs the search behind the human-style levels.",
    url: "models/katago-small.bin.gz",
    sizeMB: 3.8,
    bundled: true,
  },
  human: {
    id: "human",
    name: "Human-style network",
    purpose: "Needed for the 20 kyu to 9 dan levels. Plays like people of the chosen rank.",
    // Copied onto the app's own site by the build (see .github/workflows/deploy.yml).
    url: "models/human.bin.gz",
    sizeMB: 99,
    bundled: false,
  },
  strong: {
    id: "strong",
    name: "Full-strength network",
    purpose: "Optional. Needed only for the Full strength level.",
    url: "models/strong.bin.gz",
    sizeMB: 96,
    bundled: false,
  },
};

const CACHE = "go-pocket-networks-v1";
const blobUrls = new Map<NetworkId, string>();

function absolute(url: string) { return new URL(url, document.baseURI).href; }

async function cache(): Promise<Cache | null> {
  try { return await caches.open(CACHE); } catch { return null; }
}

export async function isDownloaded(id: NetworkId): Promise<boolean> {
  const n = NETWORKS[id];
  if (n.bundled) return true;
  const c = await cache();
  return !!(c && (await c.match(absolute(n.url))));
}

/** Ask the browser not to clear our storage when space runs low. */
export async function requestPersistentStorage() {
  try { await navigator.storage?.persist?.(); } catch { /* ignore */ }
}

/** Download a network into storage. Reports bytes received / total (total may be 0 if unknown). */
export async function downloadNetwork(
  id: NetworkId, onProgress: (received: number, total: number) => void, signal?: AbortSignal,
): Promise<void> {
  const n = NETWORKS[id];
  if (n.bundled) return;
  const c = await cache();
  if (!c) throw new Error("This browser can't store files offline (Cache Storage unavailable).");
  await requestPersistentStorage();
  const res = await fetch(absolute(n.url), { signal, cache: "no-store" });
  if (res.status === 404) throw new Error("This network isn't on the app's site. Re-run the GitHub build, then try again");
  if (!res.ok || !res.body) throw new Error(`Download failed (${res.status} ${res.statusText})`);
  const total = Number(res.headers.get("content-length")) || n.sizeMB * 1024 * 1024;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    onProgress(received, total);
  }
  const blob = new Blob(chunks as BlobPart[], { type: "application/octet-stream" });
  if (blob.size < 1024 * 1024) throw new Error("The download was too small to be a KataGo network.");
  await c.put(absolute(n.url), new Response(blob, { headers: { "content-type": "application/octet-stream", "content-length": String(blob.size) } }));
}

export async function deleteNetwork(id: NetworkId) {
  const n = NETWORKS[id];
  if (n.bundled) return;
  const c = await cache();
  await c?.delete(absolute(n.url));
  const u = blobUrls.get(id);
  if (u) { URL.revokeObjectURL(u); blobUrls.delete(id); }
}

/** A URL the engine's worker can fetch the network from, or null if not downloaded. */
export async function networkUrl(id: NetworkId): Promise<string | null> {
  const n = NETWORKS[id];
  if (n.bundled) return absolute(n.url);
  const existing = blobUrls.get(id);
  if (existing) return existing;
  const c = await cache();
  const hit = await c?.match(absolute(n.url));
  if (!hit) return null;
  const url = URL.createObjectURL(await hit.blob());
  blobUrls.set(id, url);
  return url;
}

/** Storage used and available, in MB, if the browser reports it. */
export async function storageEstimate(): Promise<{ usedMB: number; quotaMB: number } | null> {
  try {
    const e = await navigator.storage?.estimate?.();
    if (!e) return null;
    return { usedMB: Math.round((e.usage || 0) / 1048576), quotaMB: Math.round((e.quota || 0) / 1048576) };
  } catch { return null; }
}
