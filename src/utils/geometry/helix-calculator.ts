/**
 * Helix coordinate calculation library
 * Pure functions specialized for calculating coordinates of helix structures
 */

import { Position } from "../block-optimizer.js";

/**
 * Calculate helix coordinates (prioritizing continuity)
 * @param start Start coordinate of the helix
 * @param height Height of the helix
 * @param radius Radius of the helix
 * @param turns Number of turns of the helix
 * @param axis Axis direction of the helix
 * @param direction Side of the axis to which the helix grows
 * @param handedness Handedness of the screw. A right-handed one turns
 *   counter-clockwise, seen from the end it grows towards.
 * @returns Array of coordinates that make up the helix
 */
export function calculateHelixPositions(
  start: Position,
  height: number,
  radius: number,
  turns: number,
  axis: "x" | "y" | "z" = "y",
  direction: "positive" | "negative" = "positive",
  handedness: "right" | "left" = "left"
): Position[] {
  const positionSet = new Set<string>();
  const positions: Position[] = [];

  // Density calculation based on the arc length of the helix
  const circumference = 2 * Math.PI * radius;
  const totalArcLength = circumference * turns;
  const helixLength = Math.sqrt(
    totalArcLength * totalArcLength + height * height
  );
  const steps = Math.max(height * 2, Math.round(helixLength)); // Density that preserves continuity

  const growth = direction === "positive" ? height : -height;
  // Turning from cosine to sine is right-handed along +x and +z, and left-handed
  // along +y. Growing the other way swaps the hands.
  const turnsRight = (axis !== "y") === (direction === "positive");
  const spin = turnsRight === (handedness === "right") ? 1 : -1;

  for (let i = 0; i <= steps; i++) {
    const progress = i / steps;
    const angle = turns * 2 * Math.PI * progress;

    const dx = Math.cos(angle) * radius;
    const dz = Math.sin(angle) * radius * spin;

    let pos: Position;

    if (axis === "y") {
      const y = start.y + growth * progress;
      pos = {
        x: Math.round(start.x + dx),
        y: Math.round(y),
        z: Math.round(start.z + dz),
      };
    } else if (axis === "x") {
      const x = start.x + growth * progress;
      pos = {
        x: Math.round(x),
        y: Math.round(start.y + dx),
        z: Math.round(start.z + dz),
      };
    } else {
      // axis === 'z'
      const z = start.z + growth * progress;
      pos = {
        x: Math.round(start.x + dx),
        y: Math.round(start.y + dz),
        z: Math.round(z),
      };
    }

    // Remove duplicate coordinates (while preserving continuity)
    const posKey = `${pos.x},${pos.y},${pos.z}`;
    if (!positionSet.has(posKey)) {
      positionSet.add(posKey);
      positions.push(pos);
    }
  }

  return positions;
}
