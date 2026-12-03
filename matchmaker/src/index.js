// Go Pocket matchmaker: a Cloudflare Worker that introduces two players.
//
// Each game code gets its own Durable Object ("room"). The host and the guest
// connect to it with a WebSocket, and the room passes WebRTC connection details
// between them so the two devices can talk directly. If a direct connection isn't
// possible, the room also passes game messages along (they're tiny).
//
// Endpoints
//   GET /health                                   -> {"ok":true,"version":1}
//   GET /ws?code=ABCDE&role=host|guest&token=...  -> WebSocket into that room
//
// Messages from the app (JSON):
//   {"type":"signal","data":...}   WebRTC offer/answer/candidate, forwarded to the other player
//   {"type":"relay","data":...}    game message, forwarded to the other player
//   {"type":"ping"}                answered with {"type":"pong"}
//   {"type":"end"}                 host closes the room for good
// Messages to the app:
//   {"type":"welcome","role":"host"|"guest","peer":bool}  connected; is the other player here?
//   {"type":"peer","connected":bool}                       the other player came or went
//   {"type":"signal"|"relay","data":...}                   forwarded from the other player
//   {"type":"error","code":"in-use"|"no-game"|"full"|"bad-request"|"too-fast"|"too-big"|"ended"}

export const VERSION = 1;
/** Game codes: 5 characters, no look-alikes (no I, O, 0, 1). */
export const CODE_RE = /^[A-HJ-NP-Z2-9]{5}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_MESSAGE = 16 * 1024;
/** Per connection: at most this many messages in RATE_WINDOW_MS. */
const RATE_LIMIT = 120;
const RATE_WINDOW_MS = 10_000;
/** A room nobody has touched for this long is deleted. */
const ROOM_TTL_MS = 24 * 60 * 60 * 1000;

const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } });

function originAllowed(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return true; // not a browser page (e.g. a health check)
  const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return allowed.length === 0 || allowed.includes(origin);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = { "access-control-allow-origin": request.headers.get("Origin") || "*" };
    if (url.pathname === "/health") return json({ ok: true, version: VERSION }, 200, cors);
    if (url.pathname !== "/ws") return json({ error: "not found" }, 404, cors);
    if (request.headers.get("Upgrade") !== "websocket") return json({ error: "expected a WebSocket" }, 426, cors);
    if (!originAllowed(request, env)) return json({ error: "origin not allowed" }, 403);
    const code = (url.searchParams.get("code") || "").toUpperCase();
    const role = url.searchParams.get("role");
    const token = url.searchParams.get("token") || "";
    if (!CODE_RE.test(code) || (role !== "host" && role !== "guest") || !TOKEN_RE.test(token)) {
      return json({ error: "bad request" }, 400, cors);
    }
    const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
    return stub.fetch(request);
  },
};

/**
 * One game code's waiting room. Uses the WebSocket Hibernation API, so an idle
 * room costs nothing while the players are thinking.
 */
export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    // eslint-disable-next-line no-undef
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    await this.accept(server, {
      role: url.searchParams.get("role"),
      token: url.searchParams.get("token") || "",
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  /** The room logic, separate from fetch() so it can be tested without Cloudflare. */
  async accept(ws, { role, token }) {
    const storage = this.ctx.storage;
    const hostToken = await storage.get("hostToken");
    const guestToken = await storage.get("guestToken");
    const ended = await storage.get("ended");

    const refuse = (code) => {
      this.ctx.acceptWebSocket(ws, ["refused"]);
      ws.serializeAttachment({ role: "refused" });
      ws.send(JSON.stringify({ type: "error", code }));
      ws.close(1008, code);
    };

    if (ended) return refuse("ended");
    if (role === "host") {
      if (hostToken && hostToken !== token) return refuse("in-use");
      if (!hostToken) {
        await storage.put("hostToken", token);
        await storage.put("created", Date.now());
      }
    } else {
      if (!hostToken) return refuse("no-game");
      if (guestToken && guestToken !== token) return refuse("full");
      if (!guestToken) await storage.put("guestToken", token);
    }

    // Same player reconnecting: the new connection replaces the old one.
    for (const old of this.ctx.getWebSockets(role)) {
      try { old.close(1000, "replaced"); } catch { /* already closed */ }
    }
    this.ctx.acceptWebSocket(ws, [role]);
    ws.serializeAttachment({ role, windowStart: Date.now(), count: 0 });

    const otherRole = role === "host" ? "guest" : "host";
    const other = this.open(otherRole);
    ws.send(JSON.stringify({ type: "welcome", role, peer: !!other }));
    if (other) other.send(JSON.stringify({ type: "peer", connected: true }));
    await storage.setAlarm(Date.now() + ROOM_TTL_MS);
  }

  /** The other player's live connection, if any. */
  open(role) {
    return this.ctx.getWebSockets(role).find((s) => s.readyState === undefined || s.readyState === 1) || null;
  }

  async webSocketMessage(ws, message) {
    const att = ws.deserializeAttachment() || {};
    if (!att.role || att.role === "refused") return;
    const size = typeof message === "string" ? message.length : message.byteLength;
    if (size > MAX_MESSAGE) return ws.send(JSON.stringify({ type: "error", code: "too-big" }));

    // Simple rate limit, so one misbehaving page can't use up the free allowance.
    const now = Date.now();
    if (now - (att.windowStart || 0) > RATE_WINDOW_MS) { att.windowStart = now; att.count = 0; }
    att.count = (att.count || 0) + 1;
    ws.serializeAttachment(att);
    if (att.count > RATE_LIMIT) return ws.send(JSON.stringify({ type: "error", code: "too-fast" }));

    let msg;
    try { msg = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message)); }
    catch { return ws.send(JSON.stringify({ type: "error", code: "bad-request" })); }

    if (msg.type === "ping") return ws.send(JSON.stringify({ type: "pong" }));
    if (msg.type === "signal" || msg.type === "relay") {
      const other = this.open(att.role === "host" ? "guest" : "host");
      if (other) other.send(JSON.stringify({ type: msg.type, data: msg.data }));
      return;
    }
    if (msg.type === "end" && att.role === "host") {
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.put("ended", true);
      await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
      for (const s of this.ctx.getWebSockets()) {
        if (s === ws) continue;
        try { s.send(JSON.stringify({ type: "error", code: "ended" })); s.close(1000, "ended"); } catch { /* gone */ }
      }
      return;
    }
    ws.send(JSON.stringify({ type: "error", code: "bad-request" }));
  }

  async webSocketClose(ws, code, reason) {
    // Finish the closing handshake.
    try { ws.close(code === 1005 || code === 1006 || !code ? 1000 : code, reason || ""); } catch { /* already closed */ }
    const att = ws.deserializeAttachment() || {};
    if (!att.role || att.role === "refused") return;
    // Only report a departure if this was the player's current connection.
    const stillHere = this.ctx.getWebSockets(att.role).some((s) => s !== ws && (s.readyState === undefined || s.readyState === 1));
    if (stillHere) return;
    const other = this.open(att.role === "host" ? "guest" : "host");
    if (other) other.send(JSON.stringify({ type: "peer", connected: false }));
  }

  async webSocketError(ws) {
    return this.webSocketClose(ws);
  }

  /** Clean up rooms nobody has used for a day. */
  async alarm() {
    const live = this.ctx.getWebSockets().filter((s) => (s.deserializeAttachment() || {}).role !== "refused");
    if (live.length) return this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
    await this.ctx.storage.deleteAll();
  }
}
