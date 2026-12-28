// Selection, filters and undo on the synthetic scene. Run: node test/scene.test.js [samples folder]
const fs = require('fs'); const path = require('path'); const os = require('os'); const { execFileSync } = require('child_process');
const F = require('../app/renderer/js/formats.js');
const { SplatScene, SEL, DEL, HIDE } = require('../app/renderer/js/scene.js');
let failures = 0;
const ok = (c, m) => { if (!c) { failures++; console.log('FAIL', m); } else console.log('ok  ', m); };
const dir = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'ss-'));
const plyPath = path.join(dir, 'chapel.ply');
if (!fs.existsSync(plyPath)) execFileSync('node', [path.join(__dirname, '..', 'tools', 'make-sample.js'), plyPath]);
const info = { clean: 23179 };
const sc = new SplatScene(F.readPly(new Uint8Array(fs.readFileSync(plyPath))));
const N = sc.n;
ok(sc.counts().visible === N, 'all visible at start');

// Floaters: the sample has 2100 noise splats after the first 23179 clean ones.
let t0 = Date.now();
const cell = sc.defaultCellSize();
const sparse = sc.maskSparse(cell * 1.5, 4);
let tp = 0, fp = 0; for (let i = 0; i < N; i++) if (sparse[i]) { if (i >= info.clean) tp++; else fp++; }
ok(tp > 1000 && fp < 100, 'isolated-splat filter finds floaters (found ' + tp + ' of 2100, ' + fp + ' false) in ' + (Date.now() - t0) + ' ms');
t0 = Date.now();
const clusters = sc.maskSmallClusters(cell * 1.5, 0.05);
tp = 0; fp = 0; for (let i = 0; i < N; i++) if (clusters[i]) { if (i >= info.clean) tp++; else fp++; }
ok(tp > 1200 && fp === 0, 'detached-cluster filter finds junk (found ' + tp + ', ' + fp + ' false) in ' + (Date.now() - t0) + ' ms');
let blob = 0; for (let i = N - 600; i < N; i++) blob += clusters[i]; ok(blob === 600, 'the far blob is caught as one detached cluster');

// Select + delete + undo/redo
sc.select(clusters, 'set', 'Detached clusters');
ok(sc.counts().selected === tp, 'selection applied');
sc.deleteSelected();
ok(sc.counts().deleted === tp && sc.counts().selected === 0, 'delete removes the selection');
const kept = sc.keptIndices();
ok(kept.length === N - tp, 'kept indices exclude deleted');
sc.undo(); ok(sc.counts().deleted === 0 && sc.counts().selected === tp, 'undo restores');
sc.redo(); ok(sc.counts().deleted === tp, 'redo re-deletes');

// Coalesced slider changes make one undo step
sc.select(sc.maskOpacityBelow(0.2), 'set', 'Opacity', 'op');
sc.select(sc.maskOpacityBelow(0.3), 'set', 'Opacity', 'op');
const depth = sc.undoStack.length;
sc.select(sc.maskOpacityBelow(0.4), 'set', 'Opacity', 'op');
ok(sc.undoStack.length === depth, 'slider changes coalesce into one undo step');
sc.undo(); ok(sc.counts().selected === 0, 'one undo clears the slider selection');

// Box crop in display space (y-down data shown y-up): keep a box around the building
sc.setUpAxis('y-down');
const box = sc.maskBox([0, 1.3, -0.5], [2.2, 1.5, 1.7]);
sc.deleteWhereNot(box, 'Crop');
const c = sc.counts();
ok(c.visible > 3000 && c.visible < 15000, 'crop box keeps the building (' + c.visible + ' visible)');
const b = sc.bounds('visible');
ok(b.max[1] <= 2.81 && b.min[1] >= -0.21, 'cropped bounds inside the box in display space');
sc.undo();

// Hide/unhide
sc.select((i) => i < 100, 'set'); sc.hideSelected(); ok(sc.counts().hidden === 100, 'hide');
ok(sc.keptIndices(true).length === N - tp && sc.keptIndices(false).length === N - tp - 100, 'hidden splats kept or left out on save as chosen');
sc.unhideAll(); ok(sc.counts().hidden === 0, 'show hidden');

// Save round trip after cleaning
const out = F.writeSplatPly(sc.data, sc.keptIndices());
const total = out.reduce((a, x) => a + x.length, 0); const buf = new Uint8Array(total); let o = 0; for (const x of out) { buf.set(x, o); o += x.length; }
const back = F.readPly(buf);
ok(back.count === N - tp, 'cleaned file has ' + back.count + ' splats');

// Performance on a large synthetic set (2 million splats)
const big = { count: 2e6, positions: new Float32Array(6e6), scales: new Float32Array(6e6).fill(-4), rotations: new Float32Array(8e6), fdc: new Float32Array(6e6), opacity: new Float32Array(2e6) };
for (let i = 0; i < 6e6; i++) big.positions[i] = Math.random() * 10;
const bs = new SplatScene(big);
t0 = Date.now(); bs.selectAll(); const tSel = Date.now() - t0;
t0 = Date.now(); bs.maskSparse(bs.defaultCellSize(), 3); const tSparse = Date.now() - t0;
t0 = Date.now(); bs.undo(); const tUndo = Date.now() - t0;
console.log('     2M splats: select all ' + tSel + ' ms, isolated filter ' + tSparse + ' ms, undo ' + tUndo + ' ms');
ok(tSel < 1500 && tSparse < 15000, 'large scene operations stay fast');

console.log(failures ? failures + ' FAILED' : 'all scene tests passed');
process.exit(failures ? 1 : 0);
