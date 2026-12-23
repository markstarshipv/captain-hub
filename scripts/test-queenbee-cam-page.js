// Page-model test for the Queen Bee main page's Cameras section.
//
// Extracts camModel (and the time helpers it uses) from the served
// page and checks the tile model: a fresh still shows its capture
// time, a still older than 10 minutes shows a plain age instead, a
// missing capture time shows neither, and bad input degrades to no
// tiles. Also checks the section is wired into the page and that the
// share viewer page never references the still endpoints.
//
// Run: node scripts/test-queenbee-cam-page.js  (exit 0 = pass)
'use strict';
const fs = require('fs');
const path = require('path');

let failures = 0;
function check(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name);
  if (!cond) failures++;
}

const page = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'queenbee', 'index.html'), 'utf8');
const viewer = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'queenbee', 'view.html'), 'utf8');

function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('function not found: ' + name);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error('unterminated function: ' + name);
}

try {
  const constLine = (page.match(/const CAM_STALE_MS = [^;]+;/) || [])[0];
  if (!constLine) throw new Error('CAM_STALE_MS const not found');
  const src = constLine + '\n' + ['fmtClock', 'fmtDayTime', 'fmtDur', 'camModel']
    .map(n => extractFn(page, n)).join('\n');
  const mod = {};
  new Function('module', 'exports', src +
    ';module.exports = { camModel, fmtDayTime };')(mod, mod.exports);
  const { camModel, fmtDayTime } = mod.exports;

  const NOW = Date.parse('2026-12-23T20:10:00.000Z');
  const iso = ms => new Date(ms).toISOString();

  const fresh = camModel([{ camera: 'boat_1', caption: 'Boat 1',
    capturedAt: iso(NOW - 3 * 60000) }], NOW);
  check('fresh still is not stale and shows its capture time',
    fresh.length === 1 && fresh[0].stale === false &&
    fresh[0].whenText === fmtDayTime(iso(NOW - 3 * 60000)) &&
    fresh[0].whenText !== '');

  const stale = camModel([{ camera: 'boat2', caption: 'Boat2',
    capturedAt: iso(NOW - 25 * 60000) }], NOW);
  check('still over 10 minutes old shows a plain age',
    stale.length === 1 && stale[0].stale === true &&
    stale[0].whenText === '25M OLD');

  const edge = camModel([{ camera: 'boat3', caption: 'Boat3',
    capturedAt: iso(NOW - 10 * 60000) }], NOW);
  check('still exactly 10 minutes old is not yet stale',
    edge.length === 1 && edge[0].stale === false);

  const noTime = camModel([{ camera: 'boat4', caption: 'Boat4' }], NOW);
  check('missing capture time shows no time and no age',
    noTime.length === 1 && noTime[0].whenText === '' &&
    noTime[0].stale === false && noTime[0].capturedAt === null);

  check('bad input degrades to no tiles',
    camModel(null, NOW).length === 0 &&
    camModel([{ caption: 'No Name' }, null, 'x'], NOW).length === 0);

  const noCap = camModel([{ camera: 'boat_5', capturedAt: iso(NOW) }], NOW);
  check('caption falls back to the stream name',
    noCap.length === 1 && noCap[0].caption === 'boat_5');

  check('page has the Cameras section and wiring',
    page.includes('id="sec-cameras"') && page.includes('id="camBody"') &&
    page.includes('/queenbee/api/cams.json') &&
    page.includes('/queenbee/api/cam/'));
  check('viewer page never references the still endpoints',
    !viewer.includes('/api/cam') && !viewer.includes('cams.json'));
} catch (e) {
  console.log('FAIL  harness error: ' + (e && e.stack || e));
  failures++;
}
console.log(failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S)');
process.exit(failures === 0 ? 0 : 1);
