// Connection to another player: introduced by the matchmaker (a Cloudflare
// Worker), then a direct WebRTC data channel. While the direct link isn't up (or
// can't be made on some networks), messages go through the matchmaker instead.

/** The matchmaker's address (set once it's deployed). */
export const MATCHMAKER_URL = "https://go-pocket-match.sean-e-westberry.workers.dev";

export type Role = "host" | "guest";
export type LinkStatus =
  | "connecting"   // reaching the matchmaker
  | "waiting"      // in the room, the other player isn't here (yet)
  | "linking"      // both here, setting up the direct link
  | "direct"       // playing over the direct link
  | "relay"        // playing through the matchmaker
  | "offline"      // lost the matchmaker; retrying
  | "error";       // can't continue (see detail)

export type LinkError = "in-use" | "no-game" | "full" | "ended" | "bad-request" | "too-fast" | "too-big" | "unreachable";

export interface LinkOptions {
  url?: string;
  code: string;
  role: Role;
  /** Random per device and game, so the same player can reconnect. */
  token: string;
  onMessage: (data: unknown) => void;
  onStatus: (status: LinkStatus, detail?: LinkError) => void;
  /** How long to try for a direct link before relying on the matchmaker. */
  directTimeoutMs?: number;
  /** For testing: never try a direct link. */
  disableDirect?: boolean;
}

const ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const FATAL: LinkError[] = ["in-use", "no-game", "full", "ended", "bad-request"];

/** A new 5-character game code (no look-alike characters). */
export function newCode(): string {
  const r = crypto.getRandomValues(new Uint8Array(5));
  return Array.from(r, (b) => CODE_CHARS[b % CODE_CHARS.length]).join("");
}
export function newToken(): string {
  const r = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...r)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
/** Tidy what a player typed: upper case, no spaces or dashes, "GO-" prefix allowed. */
export function cleanCode(s: string): string {
  return s.toUpperCase().replace(/^GO-?/, "").replace(/[^A-Z0-9]/g, "");
}
export const validCode = (s: string) => /^[A-HJ-NP-Z2-9]{5}$/.test(s);

type Signal =
  | { sid: number; kind: "offer" | "answer"; sdp: string }
  | { sid: number; kind: "ice"; candidate: RTCIceCandidateInit };

export class GameLink {
  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private sid = 0;
  private peerHere = false;
  private closed = false;
  private retry = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private directTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingIce: RTCIceCandidateInit[] = [];
  private _status: LinkStatus = "connecting";
  private _detail: LinkError | undefined;

  constructor(private opts: LinkOptions) {}

  get status() { return this._status; }
  get detail() { return this._detail; }
  get code() { return this.opts.code; }
  get role() { return this.opts.role; }
  /** True when a message sent now will reach the other player. */
  get connected() { return this._status === "direct" || this._status === "relay"; }

  start() {
    this.closed = false;
    this.openSocket();
  }

  /** Leave. The host can also end the room so nobody can join it again. */
  close(endRoom = false) {
    if (endRoom && this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: "end" }));
    this.closed = true;
    clearTimeout(this.retryTimer);
    clearInterval(this.pingTimer);
    this.dropDirect();
    try { this.ws?.close(1000, "bye"); } catch { /* ignore */ }
    this.ws = null;
  }

  /** Send a game message. Returns false if it can't be delivered right now. */
  send(data: unknown): boolean {
    const text = JSON.stringify(data);
    if (this.dc?.readyState === "open") {
      try { this.dc.send(text); return true; } catch { /* fall through to relay */ }
    }
    if (this.peerHere && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "relay", data }));
      return true;
    }
    return false;
  }

  // ---------- Matchmaker socket ----------
  private setStatus(s: LinkStatus, detail?: LinkError) {
    if (s === this._status && detail === this._detail) return;
    this._status = s;
    this._detail = detail;
    this.opts.onStatus(s, detail);
  }

  private openSocket() {
    const base = (this.opts.url ?? MATCHMAKER_URL).replace(/\/$/, "").replace(/^http/, "ws");
    if (!base) return this.setStatus("error", "unreachable");
    const q = new URLSearchParams({ code: this.opts.code, role: this.opts.role, token: this.opts.token });
    let ws: WebSocket;
    try { ws = new WebSocket(`${base}/ws?${q}`); }
    catch { return this.scheduleRetry(); }
    this.ws = ws;
    if (this._status !== "offline") this.setStatus("connecting");
    ws.onmessage = (e) => this.onSocketMessage(String(e.data));
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearInterval(this.pingTimer);
      if (this.closed || this._status === "error") return;
      // A direct link can carry on without the matchmaker.
      if (this.dc?.readyState !== "open") this.setStatus("offline");
      this.scheduleRetry();
    };
    ws.onopen = () => {
      this.retry = 0;
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
      }, 25_000);
    };
  }

  private scheduleRetry() {
    if (this.closed) return;
    clearTimeout(this.retryTimer);
    const delay = Math.min(15_000, 1000 * 2 ** this.retry++);
    this.retryTimer = setTimeout(() => this.openSocket(), delay);
  }

  private onSocketMessage(text: string) {
    let msg: { type: string; [k: string]: unknown };
    try { msg = JSON.parse(text); } catch { return; }
    switch (msg.type) {
      case "welcome":
        this.peerChanged(!!msg.peer, true);
        break;
      case "peer":
        this.peerChanged(!!msg.connected, false);
        break;
      case "signal":
        void this.onSignal(msg.data as Signal);
        break;
      case "relay":
        this.opts.onMessage(msg.data);
        break;
      case "error": {
        const code = msg.code as LinkError;
        if (FATAL.includes(code)) {
          this.setStatus("error", code);
          this.close();
        }
        break;
      }
    }
  }

  private peerChanged(here: boolean, fromWelcome: boolean) {
    const wasHere = this.peerHere;
    this.peerHere = here;
    if (!here) {
      // The direct link doesn't need the matchmaker: if it's still open, the other
      // player only lost their matchmaker connection, so keep playing.
      if (this.dc?.readyState === "open") return;
      this.dropDirect();
      this.setStatus("waiting");
      return;
    }
    if (this.dc?.readyState === "open") return this.setStatus("direct");
    if (!wasHere || fromWelcome || !this.pc) this.beginDirect();
  }

  // ---------- Direct link (WebRTC) ----------
  private beginDirect() {
    this.dropDirect();
    if (this.opts.disableDirect || typeof RTCPeerConnection === "undefined") return this.setStatus("relay");
    this.setStatus("linking");
    clearTimeout(this.directTimer);
    this.directTimer = setTimeout(() => {
      if (this.dc?.readyState !== "open" && this.peerHere) this.setStatus("relay");
    }, this.opts.directTimeoutMs ?? 6000);
    // The host always makes the offer, so both sides never offer at once.
    if (this.opts.role === "host") void this.makeOffer();
  }

  private newPeerConnection(sid: number) {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.pc = pc;
    this.pendingIce = [];
    pc.onicecandidate = (e) => {
      if (e.candidate && this.sid === sid) this.signal({ sid, kind: "ice", candidate: e.candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        this.dropDirect();
        if (this.peerHere) this.setStatus(this.ws?.readyState === WebSocket.OPEN ? "relay" : "offline");
      }
    };
    pc.ondatachannel = (e) => this.useChannel(e.channel);
    return pc;
  }

  private async makeOffer() {
    const sid = ++this.sid;
    const pc = this.newPeerConnection(sid);
    this.useChannel(pc.createDataChannel("game", { ordered: true }));
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (this.sid === sid) this.signal({ sid, kind: "offer", sdp: offer.sdp ?? "" });
    } catch {
      if (this.peerHere) this.setStatus("relay");
    }
  }

  private async onSignal(s: Signal) {
    if (!s || typeof s.sid !== "number" || this.opts.disableDirect) return;
    try {
      if (s.kind === "offer" && this.opts.role === "guest") {
        this.dropDirect();
        this.sid = s.sid;
        const pc = this.newPeerConnection(s.sid);
        await pc.setRemoteDescription({ type: "offer", sdp: s.sdp });
        for (const c of this.pendingIce.splice(0)) await pc.addIceCandidate(c).catch(() => undefined);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.signal({ sid: s.sid, kind: "answer", sdp: answer.sdp ?? "" });
        if (this._status !== "direct") this.setStatus("linking");
      } else if (s.kind === "answer" && this.opts.role === "host" && s.sid === this.sid && this.pc) {
        await this.pc.setRemoteDescription({ type: "answer", sdp: s.sdp });
        for (const c of this.pendingIce.splice(0)) await this.pc.addIceCandidate(c).catch(() => undefined);
      } else if (s.kind === "ice" && s.sid === this.sid) {
        if (this.pc?.remoteDescription) await this.pc.addIceCandidate(s.candidate).catch(() => undefined);
        else this.pendingIce.push(s.candidate);
      }
    } catch {
      if (this.peerHere && this._status !== "direct") this.setStatus("relay");
    }
  }

  private useChannel(dc: RTCDataChannel) {
    this.dc = dc;
    dc.onopen = () => {
      if (this.dc !== dc) return;
      clearTimeout(this.directTimer);
      this.setStatus("direct");
    };
    dc.onmessage = (e) => {
      try { this.opts.onMessage(JSON.parse(String(e.data))); } catch { /* ignore */ }
    };
    dc.onclose = () => {
      if (this.dc !== dc) return;
      this.dc = null;
      if (this.closed) return;
      if (this.peerHere && this.ws?.readyState === WebSocket.OPEN) this.setStatus("relay");
      else if (!this.peerHere) this.setStatus("waiting");
      else this.setStatus("offline");
    };
  }

  private dropDirect() {
    clearTimeout(this.directTimer);
    const dc = this.dc, pc = this.pc;
    this.dc = null;
    this.pc = null;
    try { dc?.close(); } catch { /* ignore */ }
    try { pc?.close(); } catch { /* ignore */ }
  }

  private signal(data: Signal) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: "signal", data }));
  }
}
