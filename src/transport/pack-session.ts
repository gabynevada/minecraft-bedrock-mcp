import { randomUUID } from "node:crypto";
import {
  negotiateCapabilities,
  PACK_LIMITS,
  PACK_REVISION,
  supportsRevision,
  type EventBody,
  type HelloBody,
  type HelloResponse,
  type PackPlayer,
} from "./task-protocol.js";

function validRevision(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}
function validRoster(
  players: PackPlayer[] | undefined
): players is PackPlayer[] {
  return (
    Array.isArray(players) &&
    players.length <= PACK_LIMITS.roster &&
    players.every((p) => typeof p?.name === "string" && p.name.length > 0)
  );
}

/** A registration can resume the same world after a transport timeout.
 * Generation survives disconnection. Credentials and live state do not. */
export class PackSession {
  token = randomUUID();
  connection = new AbortController();
  connected = false;
  connectedAt: Date | null = null;
  lastPollAt = 0;
  worldName = "Unknown";
  generation: string | null = null;
  modern = false;
  features = negotiateCapabilities();
  localPlayer: PackPlayer | null = null;
  players: PackPlayer[] = [];
  private rosterRevision = -1;
  private registration = 0;

  get epoch() {
    return this.registration;
  }
  register(body: HelloBody, replace: () => void) {
    const modern = supportsRevision(body);
    if (
      body.protocolRevision !== undefined &&
      (!modern ||
        typeof body.generation !== "string" ||
        !body.generation ||
        body.generation.length > 128 ||
        !validRevision(body.rosterRevision) ||
        !validRoster(body.players))
    )
      return;
    const features = negotiateCapabilities(body.capabilities, modern);
    const generation = modern
      ? body.generation!
      : features.simulatedPlayer
        ? (body.agentGeneration ?? null)
        : null;
    features.readDispatch &&= !!generation;
    features.initialReadDispatch &&= features.readDispatch;
    const worldName = body.worldName ?? "Unknown";
    const sameWorld =
      !!generation &&
      this.generation === generation &&
      this.worldName === worldName &&
      modern === this.modern;
    if (this.connected && !sameWorld) replace();
    const previous = this.connection.signal;
    const opened = !this.connected;
    if (opened) {
      this.connection.abort(new Error("World connection changed"));
      this.connection = new AbortController();
      this.connectedAt = new Date();
      this.rosterRevision = -1;
    }
    this.registration++;
    this.connected = true;
    this.modern = modern;
    this.features = features;
    this.worldName = worldName;
    this.generation = generation;
    if (!modern || body.rosterRevision! >= this.rosterRevision) {
      this.players = body.players ?? [];
      this.localPlayer = body.localPlayer ?? null;
      this.rosterRevision = body.rosterRevision ?? -1;
    }
    this.touch();
    const reply: HelloResponse & { ok: true } = {
      ok: true,
      agentEventToken: this.token,
      ...(modern
        ? {
            protocolRevision: PACK_REVISION,
            limits: PACK_LIMITS,
            capabilities: features,
          }
        : {}),
    };
    return { previous, opened, sameWorld, reply };
  }
  disconnect() {
    this.registration++;
    this.token = randomUUID();
    this.connected = false;
    this.players = [];
    this.localPlayer = null;
  }
  touch() {
    this.lastPollAt = Date.now();
  }
  accepts(
    token: string,
    authorization: string | undefined,
    generation?: string
  ) {
    if (!this.connected || token !== this.token) return false;
    if (!this.modern && authorization === undefined) return true;
    return (
      authorization === `Bearer ${this.token}` &&
      (!this.modern || generation === this.generation)
    );
  }
  snapshot(players: PackPlayer[], revision?: number) {
    if (!validRevision(revision) || !validRoster(players)) return false;
    if (revision >= this.rosterRevision) {
      this.players = players;
      this.localPlayer =
        players.find((p) => p.name === this.localPlayer?.name) ??
        players[0] ??
        null;
      this.rosterRevision = revision;
    }
    return true;
  }
  applyEvent(ev: EventBody): boolean {
    if (this.modern && ev.type !== "chat") {
      if (
        !validRevision(ev.rosterRevision) ||
        ev.rosterRevision <= this.rosterRevision
      )
        return false;
      this.rosterRevision = ev.rosterRevision;
    }
    switch (ev.type) {
      case "playerJoin":
      case "playerUpdate":
        if (ev.playerName) {
          this.players = this.players.filter((p) => p.name !== ev.playerName);
          const joined: PackPlayer = ev.player ?? {
            name: ev.playerName,
            xuid: null,
            isLocalPlayer: false,
            isValid: true,
            isLoaded: true,
            rawName: ev.playerName,
            uniqueId: null,
            uuid: null,
            deviceId: null,
          };
          this.players.push(joined);
          // hello may arrive before any player is online, leaving localPlayer
          // null forever. Adopt the first player to join so tools that default
          // to "the connected player" work in the common single-player case.
          if (!this.localPlayer || this.localPlayer.name === joined.name)
            this.localPlayer = joined;
        }
        break;
      case "playerLeave":
        if (ev.playerName) {
          this.players = this.players.filter((p) => p.name !== ev.playerName);
          if (this.localPlayer?.name === ev.playerName) {
            this.localPlayer = this.players[0] ?? null;
          }
        }
        break;
    }
    return true;
  }
}
