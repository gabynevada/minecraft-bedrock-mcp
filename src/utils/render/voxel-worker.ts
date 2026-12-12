import { parentPort } from "node:worker_threads";
import {
  renderVoxelViews,
  toToolImages,
  type VoxelViewInput,
} from "./views.js";

const port = parentPort!;
port.on("message", (input: VoxelViewInput) => {
  try {
    port.postMessage({ images: toToolImages(renderVoxelViews(input)) });
  } catch (error) {
    port.postMessage({ error: String(error) });
  }
});
