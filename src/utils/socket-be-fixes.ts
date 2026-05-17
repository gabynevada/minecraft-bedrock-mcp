import { Network, WorldRemoveSignal } from "socket-be";

/**
 * Runtime fix for an upstream `socket-be` bug (still present through v2.6.0).
 *
 * `Network.onConnectionClose` looks up the `World` for a closing connection and
 * immediately calls `world.onDisconnect()`. When a connection closes before it
 * was ever registered in `server.worlds` (e.g. a quick connect/disconnect or a
 * failed handshake), `world` is `undefined`, so the call throws a `TypeError`.
 * Because the method is bound directly as the WebSocket `"close"` listener,
 * the throw becomes an uncaught exception and crashes the MCP server.
 *
 * This replaces the method with a null-guarded version. It mirrors the original
 * behaviour exactly when a world exists, and otherwise just cleans up the
 * connection and returns. Keeping the fix here (instead of patch-package
 * against node_modules) makes it version-controlled, visible, and survives a
 * clean `npm install`.
 *
 * Remove this once the guard lands upstream in `socket-be`.
 */
Network.prototype.onConnectionClose = function (
  this: Network,
  connection,
  code
): void {
  const world = this.server.worlds.get(connection);
  if (!world) {
    this.connections.delete(connection);
    return;
  }
  world.onDisconnect();
  this.server.worlds.delete(connection);
  this.connections.delete(connection);
  new WorldRemoveSignal(world, code).emit();
};
