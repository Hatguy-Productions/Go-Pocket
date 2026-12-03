// Profiles: several people can use Go Pocket on one device, each with their own
// games, puzzles, lessons and settings. Downloaded KataGo networks and the
// controller layout are shared by everyone on the device.
//
// The first profile ("main") keeps using the storage names Go Pocket always used,
// so nothing has to be moved when profiles arrive. Other profiles put their
// settings under "p:<id>:<name>" and their games in their own database.

export interface Profile {
  id: string;
  name: string;
  /** An emoji shown on a coloured circle. */
  icon: string;
  color: string;
  created: number;
}

export const MAIN = "main";
export const ICONS = ["🐉", "🦊", "🐼", "🐢", "🦉", "🐯", "🐸", "🐙", "🌸", "⭐", "🔥", "🍀", "🐱", "🐶", "🦁", "🐧"];
export const COLORS = ["#c0504d", "#d98a3d", "#c9a227", "#5a9e5a", "#3f8f8a", "#4a78b5", "#7a5ab5", "#b55a8f"];

const LIST = "pocket.profiles";
const ACTIVE = "pocket.activeProfile";

/** Settings and data that belong to each person (everything else is shared). */
export const PROFILE_KEYS = [
  "pocket.game", "pocket.prefs", "pocket.coords", "pocket.keep", "pocket.review", "pocket.name",
  "pocket.lessons", "pocket.tokens", "pocket.rumble", "pocket.movenums", "go.sound", "go.muted", "go.style",
];
const PER_PROFILE = new Set(PROFILE_KEYS);

function read<T>(k: string): T | null {
  try { const v = localStorage.getItem(k); return v ? JSON.parse(v) as T : null; } catch { return null; }
}
function write(k: string, v: unknown) {
  try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ }
}

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

export function listProfiles(): Profile[] {
  let list = read<Profile[]>(LIST);
  if (!Array.isArray(list) || !list.length) {
    // First run with profiles: everything so far becomes the first profile.
    const oldName = read<string>("pocket.name");
    list = [{ id: MAIN, name: (oldName && oldName.trim()) || `Player ${Math.floor(1000 + Math.random() * 9000)}`, icon: ICONS[0], color: COLORS[5], created: Date.now() }];
    write(LIST, list);
  }
  return list;
}

/** Read once at startup: switching profiles reloads the app. */
const active: string = (() => {
  const list = listProfiles();
  const id = read<string>(ACTIVE);
  return id && list.some((p) => p.id === id) ? id : list[0].id;
})();

export const activeId = () => active;
export function activeProfile(): Profile {
  const list = listProfiles();
  return list.find((p) => p.id === active) ?? list[0];
}

/** The storage name to use for `key` in the current profile. */
export function pkey(key: string, id = active): string {
  return id === MAIN || !PER_PROFILE.has(key) ? key : `p:${id}:${key}`;
}

/** The database holding this profile's games, reviews and puzzles. */
export function dbName(id = active): string {
  return id === MAIN ? "go-pocket" : `go-pocket-${id}`;
}

export function updateProfile(changes: Partial<Omit<Profile, "id" | "created">>, id = active) {
  const list = listProfiles().map((p) => (p.id === id ? { ...p, ...changes } : p));
  write(LIST, list);
  if (changes.name !== undefined) write(pkey("pocket.name", id), changes.name);
}

export function createProfile(name: string, icon = ICONS[0], color = COLORS[0]): Profile {
  const p: Profile = { id: newId(), name, icon, color, created: Date.now() };
  write(LIST, [...listProfiles(), p]);
  write(pkey("pocket.name", p.id), name);
  return p;
}

/** Switch profile; the app reloads so everything picks up the new person's data. */
export function switchTo(id: string) {
  write(ACTIVE, id);
  location.reload();
}

/** Delete a profile and all its data. Not allowed for the last profile. */
export async function deleteProfile(id: string): Promise<void> {
  const list = listProfiles();
  if (list.length <= 1) throw new Error("You need at least one profile.");
  write(LIST, list.filter((p) => p.id !== id));
  if (id === MAIN) {
    for (const k of PROFILE_KEYS) { try { localStorage.removeItem(k); } catch { /* ignore */ } }
  } else {
    const prefix = `p:${id}:`;
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k?.startsWith(prefix)) localStorage.removeItem(k);
    }
  }
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(dbName(id));
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
}

/** This profile's settings, for a backup. */
export function exportSettings(id = active): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of PROFILE_KEYS) {
    if (k === "pocket.game" || k === "pocket.review" || k === "pocket.tokens") continue; // in-progress things
    try { const v = localStorage.getItem(pkey(k, id)); if (v !== null) out[k] = v; } catch { /* ignore */ }
  }
  return out;
}

export function importSettings(values: Record<string, string>, id: string) {
  for (const [k, v] of Object.entries(values)) {
    if (!PER_PROFILE.has(k) || typeof v !== "string") continue;
    try { localStorage.setItem(pkey(k, id), v); } catch { /* ignore */ }
  }
}
