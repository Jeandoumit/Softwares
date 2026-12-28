const E = require('../app/renderer/js/engine.js');
const F = require('../app/renderer/js/formats.js');
const JSZip = require('jszip'); const { DOMParser } = require('@xmldom/xmldom');
const assert = require('assert'); const fs = require('fs');
(async () => {
const c = [33.8938, 35.5018]; const pr = E.makeProj(c);
const m = E.newMission('area'); m.name='Test & <site>'; m.polygon = [[-150,-100],[150,-100],[150,100],[-150,100]].map(([x,y])=>pr.inv({x,y}));
const r = E.plan(m);
const kmz = await F.buildDjiKmz(m, r, JSZip); fs.writeFileSync('/tmp/test.kmz', kmz);
const z = await JSZip.loadAsync(kmz); console.log(Object.keys(z.files));
const wl = await z.file('wpmz/waylines.wpml').async('string');
const doc = new DOMParser().parseFromString(wl, 'application/xml');
console.log('placemarks', doc.getElementsByTagName('Placemark').length, 'photos', (wl.match(/takePhoto/g)||[]).length, 'gimbal', (wl.match(/gimbalRotate</g)||[]).length);
assert.equal(doc.getElementsByTagName('Placemark').length, r.waypoints.length);
const tk = await z.file('wpmz/template.kml').async('string'); new DOMParser({onError:(l,msg)=>{throw new Error(msg)}}).parseFromString(tk,'application/xml');
// distance mode
m.captureMode='distance'; const r2=E.plan(m); const wl2 = F.buildWaylinesWpml(m, r2); console.log('multipleDistance groups', (wl2.match(/multipleDistance/g)||[]).length, 'lines', r2.lines);
// orbit POI
const mo = E.newMission('orbit'); mo.center=c; const ro=E.plan(mo); const wo=F.buildWaylinesWpml(mo, ro); assert(wo.includes('towardPOI'));
const csv = F.buildLitchiCsv(mo, ro); console.log(csv.split('\n')[0].split(',').length, csv.split('\n')[1].split(',').length);
const kml = F.buildKml(m, r2);
const shapes = F.parseKml(kml, DOMParser); console.log('roundtrip shapes', shapes.map(s=>s.kind+':'+s.name+':'+(s.kind==='point'?1:s.coords.length)));
const imp = await F.readImportFile('a.kmz', fs.readFileSync('/tmp/test.kmz'), JSZip, DOMParser); console.log('import dji kmz shapes', imp.shapes.length);
// big polygon simplification
const big=[]; for(let i=0;i<500;i++){const a=i/500*2*Math.PI; big.push(pr.inv({x:300*Math.cos(a)+5*Math.sin(17*a),y:200*Math.sin(a)}));}
console.log('simplified', F.simplifyOutline(big,60).length);
console.log(wl.slice(0, 1500));
console.log('OK');
})().catch(e=>{console.error(e);process.exit(1)});
