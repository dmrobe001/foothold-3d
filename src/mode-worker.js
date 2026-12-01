// Development only (the bundle builds its worker from the text of frame.js and structure-core.js): builds live
// structures off the main thread (frame, factorization, gravity's stresses, modes).
import { buildJob, transferList } from './structure-core.js';
onmessage = (e) => { if (e.data.ping) return postMessage({ ready: 1 }); const r = buildJob(e.data.job); postMessage({ id: e.data.id, r }, transferList(r)); };
