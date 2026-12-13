import { hasNearbyThreat } from "./defense.js";
import type { Frame, PlayerTransport } from "./transport.js";
import type { Skill } from "./skills.js";

export function visionReason(
  frame: Frame,
  offers: Record<string, Skill>,
  stuck: boolean
) {
  if (hasNearbyThreat(frame) || !frame.view.on_ground) return;
  if (stuck) return "recovery";
  if (
    frame.view.blocks.some(
      (b) => b.distance < 4 && /door|fence_gate/.test(b.block)
    )
  )
    return "doorway";
  if (offers["interact"] || offers["aim_interaction"] || offers["shelter"])
    return "interaction";
  if (offers["follow_group"]) return;
  if (
    offers["check_route"] ||
    (offers["inspect"] && !offers["advance"] && !frame.view.crosshair_entity)
  )
    return "explore";
  return;
}

// The only image source is the bound player's own camera. Reject malformed
// frames and stay well below the API's asset limits. Never save a picture.
export function usablePicture(data?: string) {
  if (
    !data ||
    data.length % 4 !== 0 ||
    data.length > 700000 ||
    !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)
  )
    return false;
  const bytes = Buffer.from(data, "base64");
  return (
    bytes.length > 57 &&
    bytes.readUInt32BE(8) === 13 &&
    bytes.subarray(-12).toString("hex") === "0000000049454e44ae426082" &&
    bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" &&
    bytes.toString("ascii", 12, 16) === "IHDR" &&
    [16, 20].every((at) => {
      const side = bytes.readUInt32BE(at);
      return side >= 280 && side <= 1568;
    })
  );
}

/** A concurrent safety poll can arrive while the image is in flight.
 * Only pair it with the same first-person view, never a previous pose. */
export function sameView(a: Frame, b: Frame) {
  const scene = ({ view: v }: Frame) => [
    v.name,
    v.lifecycle,
    v.on_ground,
    v.pitch,
    v.crosshair,
    v.crosshair_entity,
    v.blocks,
    v.visible,
  ];
  return JSON.stringify(scene(a)) === JSON.stringify(scene(b));
}

export class Vision {
  attempts = 0;
  sent = 0;
  disabled = false;
  private next = 0;
  ready(client: PlayerTransport, deadline: number) {
    return (
      !!client.glance &&
      !this.disabled &&
      Date.now() >= this.next &&
      deadline - Date.now() >= 500
    );
  }
  async capture(
    client: PlayerTransport,
    signal: AbortSignal,
    deadline: number
  ) {
    const now = Date.now();
    if (!client.glance || signal.aborted || now >= deadline) return;
    this.next = now + 4000;
    this.attempts++;
    const bound = AbortSignal.any([
      signal,
      AbortSignal.timeout(Math.min(600, Math.max(1, deadline - now - 100))),
    ]);
    const cancelled = new Promise<undefined>((resolve) =>
      bound.addEventListener("abort", () => resolve(undefined), { once: true })
    );
    const data = await Promise.race([
      client.glance(bound).catch(() => undefined),
      cancelled,
    ]);
    if (bound.aborted || !data) return;
    return {
      frame: data.frame,
      png: usablePicture(data.png) ? data.png : undefined,
    };
  }
}
