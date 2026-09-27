#!/usr/bin/env bun
/**
 * Headless Bedrock bot for the automated Tier 2 stack.
 *
 * Joins the test BDS as a real player so player-scoped MCP tools (`player`,
 * `effects`, player `sounds`) have a live target, and so spawn chunks load.
 * It does nothing but stay connected; the e2e runner targets it by username.
 *
 * Connects in OFFLINE mode (no Xbox auth) — the test server MUST run with
 * online-mode=false. The bot image vendor-patches bedrock-protocol to use
 * the pure-JS `jsp-raknet` backend (its createClient hard-requires the
 * native raknet addon otherwise), so no native build is needed anywhere.
 *
 * Self-healing: BDS may not be listening yet, or may restart — the bot
 * retries with backoff. SIGTERM/SIGINT → clean disconnect.
 */

import {
  createClient,
  type Client,
  type ClientOptions,
} from "bedrock-protocol";

const USERNAME = process.env["BOT_USERNAME"] ?? "McpTestBot";
const HOST = process.env["BDS_HOST"] ?? "minecraft-bedrock";
const PORT = Number(process.env["BDS_PORT"] ?? "19132");
const VERSION = process.env["BDS_VERSION"]; // optional; auto-detect if unset
const RETRY_MS = Number(process.env["BOT_RETRY_MS"] ?? "5000");

let client: Client | null = null;
let stopping = false;

function log(msg: string): void {
  console.error(`[bot] ${msg}`);
}

function connect(): void {
  if (stopping) return;
  log(
    `connecting to ${HOST}:${PORT} as "${USERNAME}"` +
      (VERSION ? ` (version ${VERSION})` : " (version auto)")
  );

  let alive = false;
  try {
    const opts: ClientOptions = {
      host: HOST,
      port: PORT,
      username: USERNAME,
      offline: true,
      raknetBackend: "jsp-raknet",
    };
    // VERSION is a free-form env string; bedrock-protocol types it as a
    // literal union. Auto-detect when unset.
    if (VERSION)
      opts.version = VERSION as NonNullable<ClientOptions["version"]>;
    client = createClient(opts);
  } catch (e) {
    log(`createClient threw: ${String(e)} — retrying in ${RETRY_MS}ms`);
    scheduleReconnect();
    return;
  }

  client.on("join", () => log("joined"));
  client.on("spawn", () => {
    alive = true;
    log(`spawned — anchoring player "${USERNAME}"`);
  });
  client.on("kick", (reason: unknown) =>
    log(`kicked: ${JSON.stringify(reason)}`)
  );
  client.on("error", (err: unknown) => {
    log(`error: ${err instanceof Error ? err.message : String(err)}`);
  });
  client.on("disconnect", (packet: unknown) => {
    log(`disconnected: ${JSON.stringify(packet)}`);
  });
  client.on("close", () => {
    if (stopping) return;
    log(
      `connection closed (was ${alive ? "spawned" : "never spawned"}) — ` +
        `reconnecting in ${RETRY_MS}ms`
    );
    scheduleReconnect();
  });
}

function scheduleReconnect(): void {
  try {
    client?.removeAllListeners();
  } catch {
    /* ignore */
  }
  client = null;
  if (stopping) return;
  setTimeout(connect, RETRY_MS);
}

function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  log(`${signal} — disconnecting`);
  try {
    client?.close?.();
  } catch {
    /* ignore */
  }
  // Give the disconnect packet a moment, then exit.
  setTimeout(() => process.exit(0), 500);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", (r) =>
  log(`unhandledRejection: ${String(r)}`)
);

connect();

// Heartbeat so logs show liveness even when idle.
setInterval(() => {
  if (!stopping) log(`alive (connected=${client !== null})`);
}, 30_000);
