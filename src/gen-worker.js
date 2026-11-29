// Development only (the bundle builds this worker from the text of worldgen.js): makes patches beyond the origin off the
// main thread (src/worldgen.js generatePatch). The game sends a patch's position, the origin's datum and its
// predecessors' records; the reply is the patch, its arrays transferred.
import { generatePatch } from './worldgen.js';
onmessage = async (e) => {
  if (e.data.ping) return postMessage({ ready: 1 });
  const { id, opt, at } = e.data, w = await generatePatch(opt, at);
  postMessage({ id, w }, ['H', 'HF', 'slope', 'wet', 'stream', 'moist', 'rock', 'north', 'soil', 'light', 'conShare', 'acc'].map((k) => w[k].buffer));
};
