// Development only (the bundle builds its worker from frame.js's text): computes a live structure's modes off the main thread.
import { runModeJob } from './frame.js';
onmessage = (e) => { const r = runModeJob(e.data.job); postMessage({ id: e.data.id, r }, r ? [r.w.buffer, r.phi.buffer] : []); };
postMessage({ ready: 1 });
