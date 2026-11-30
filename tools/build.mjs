// Bundle index.html + src/*.js into one self-contained page fragment: dist/foothold.html.
// The fragment omits <!doctype>/<html>/<head>/<body> because the artifact host wraps the page itself;
// browsers also open it fine directly. Run: node tools/build.mjs
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
const root = new URL('..', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
const worldgen = read('src/worldgen.js').replace(/^export (const|function|async function|let|class) /gm, '$1 ');
const captured = read('src/captured.js').replace(/^export (const|function) /gm, '$1 '); // stations captured in play, kept as tests
const gym = read('src/gym.js').replace(/^import \{[^}]*\} from '\.\/(worldgen|deadfall|captured)\.js';\n/gm, '').replace(/^export (const|function) /gm, '$1 ');
const deadfall = read('src/deadfall.js').replace(/^import \{[^}]*\} from '\.\/worldgen\.js';\n/m, '').replace(/^export (const|function\*?) /gm, '$1 ');
// the patch worker: the generator's text and its handler (it makes patches beyond the origin off the main thread)
const genWorkerSrc = `${worldgen}\nconst KEYS = ['H', 'HF', 'slope', 'wet', 'stream', 'moist', 'rock', 'north', 'soil', 'light', 'conShare', 'acc'];\nonmessage = async (e) => { if (e.data.ping) return postMessage({ ready: 1 }); const w = await generatePatch(e.data.opt, e.data.at); w.stems = predRecord(w).stems; w.treePack = packTrees(w.trees); w.trees = null; postMessage({ id: e.data.id, w }, [...KEYS, 'treePack'].map((k) => w[k].buffer)); };`;
// the skeleton module keeps its short helper names (add, dot, ...) private: it becomes one namespace object, SK
const skelSrc = read('src/skeleton.js'), skelNames = [...skelSrc.matchAll(/^export (?:const|function) (\w+)/gm)].map((m) => m[1]);
const skeleton = `const SK = (() => {\n${skelSrc.replace(/^export (const|function) /gm, '$1 ')}\nreturn { ${skelNames.join(', ')} };\n})();`;
// the physics module too: PH (its class source also goes to the worker as a string)
const phSrc = read('src/physics.js'), phNames = [...phSrc.matchAll(/^export (?:const|function|class) (\w+)/gm)].map((m) => m[1]);
const physics = `const PH = (() => {\n${phSrc.replace(/^export (const|function|class) /gm, '$1 ')}\nreturn { ${phNames.join(', ')} };\n})();`;
// the structure modules (docs/physics-v2.md): FR (frame solver; its text also goes to the mode worker), PF (the
// generation boundary), ST (live structures). PF and ST import FR, PL and worldgen, which the bundle provides.
const nsOf = (path, name, strip = []) => { let src = read(path); for (const re of strip) src = src.replace(re, ''); const names = [...src.matchAll(/^export (?:const|function|class) (\w+)/gm)].map((m) => m[1]); src = src.replace(/^export \{[^}]*\};?\n/gm, ''); const extra = [...read(path).matchAll(/^export \{ (\w+) as (\w+) \};?/gm)].map((m) => `${m[2]}: ${m[1]}`); return `const ${name} = (() => {\n${src.replace(/^export (const|function|class) /gm, '$1 ')}\nreturn { ${[...names, ...extra].join(', ')} };\n})();`; };
const frame = nsOf('src/frame.js', 'FR');
const imp = [/^import \* as (FR|PL|SC) from '\.\/(frame|plants|structure-core)\.js';\n/gm, /^import \{[^}]*\} from '\.\/(worldgen|plant-frame)\.js';\n/gm];
const core = nsOf('src/structure-core.js', 'SC', imp), plantFrame = nsOf('src/plant-frame.js', 'PF', imp), structures = nsOf('src/structures.js', 'ST', imp);
// the worker: the frame and core namespaces as text, and its handler (it builds structures off the main thread)
const workerSrc = `${frame}\n${core}\nonmessage = (e) => { if (e.data.ping) return postMessage({ ready: 1 }); const r = SC.buildJob(e.data.job); postMessage({ id: e.data.id, r }, SC.transferList(r)); };`;
const modal = `${frame}\n${core}\n${plantFrame}\n${structures}\nconst STRUCT_WORKER_SOURCE = ${JSON.stringify(workerSrc)};\nconst GEN_WORKER_SOURCE = ${JSON.stringify(genWorkerSrc)};`;
// the plants module likewise becomes a namespace, PL (its worldgen import is satisfied by the inlined worldgen)
const plSrc = read('src/plants.js').replace(/^import \{[^}]*\} from '\.\/worldgen\.js';\n/m, ''), plNames = [...plSrc.matchAll(/^export (?:const|function) (\w+)/gm)].map((m) => m[1]);
const plants = `const PL = (() => {\n${plSrc.replace(/^export (const|function) /gm, '$1 ')}\nreturn { ${plNames.join(', ')} };\n})();`;
const cardsSrc = read('src/cards.js').replace(/^export function /gm, 'function '); // the card cache (one factory function)
const game = read('src/game.js').replace(/^import \{ createCards \} from '\.\/cards\.js';\n/m, '').replace(/^import \{[^}]*\} from '\.\/(worldgen|deadfall|gym)\.js';\n/gm, '').replace(/^import \* as SK from '\.\/skeleton\.js';\n/m, '').replace(/^import \* as PL from '\.\/plants\.js';\n/m, '').replace(/^import \* as PH from '\.\/physics\.js';\n/m, '').replace(/^import \* as (FR|PF|ST|SC) from '\.\/(frame|plant-frame|structures|structure-core)\.js';\n/gm, '');
if (/^export /m.test(captured + worldgen + game + deadfall + gym + plants + skeleton + physics + modal)) throw new Error('an export line was not stripped');
if (/from '\.\/(worldgen|deadfall|skeleton|gym|plants|captured)\.js'/.test(game + deadfall + gym + plants)) throw new Error('module import not stripped');
let html = read('index.html')
  .replace(/<!doctype html>\n?/i, '').replace(/<\/?html[^>]*>\n?/g, '').replace(/<\/?head>\n?/g, '').replace(/<\/?body>\n?/g, '')
  .replace(/<meta charset[^>]*>\n?/, '').replace(/<meta name="viewport"[^>]*>\n?/, '');
html = html.replace('<script type="module" src="./src/game.js"></script>', () => `<script type="module">\n${worldgen}\n// ---- deadfall ----\n${deadfall}\n// ---- captured stations ----\n${captured}\n// ---- gym ----\n${gym}\n// ---- skeleton ----\n${skeleton}\n// ---- plants ----\n${plants}\n// ---- physics ----\n${physics}\n// ---- structures ----\n${modal}\n// ---- cards ----\n${cardsSrc}\n// ---- game ----\n${game}\n</script>`);
mkdirSync(new URL('dist/', root), { recursive: true });
writeFileSync(new URL('dist/foothold.html', root), html);
console.log(`dist/foothold.html  ${(html.length / 1024).toFixed(0)} KB`);
