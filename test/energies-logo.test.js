const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const lib = fs.readFileSync(path.join(root, 'src/lib.js'), 'utf8');
const worker = fs.readFileSync(path.join(root, 'src/worker.js'), 'utf8');
const ingest = fs.readFileSync(path.join(root, 'scripts/ingest.mjs'), 'utf8');
const index = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');

test('custom Energies logos map SVE and MEE to generated assets', () => {
  assert.match(lib, /24382: "\/set-logos\/sve\.svg"/);
  assert.match(lib, /24461: "\/set-logos\/mee\.svg"/);
  for (const name of ['sve', 'mee']) {
    const svg = fs.readFileSync(path.join(root, 'public/set-logos', `${name}.svg`), 'utf8');
    assert.match(svg, /^<svg /);
    assert.match(svg, /data:image\/jpeg;base64,/);
    assert.ok(svg.length > 50000, `${name}.svg carries the composite image`);
  }
});

test('Worker overrides logo_url and ingest records custom source', () => {
  assert.match(worker, /CUSTOM_SET_LOGOS\[x\.group_id\]/);
  assert.match(ingest, /logoSource = "custom"/);
  assert.match(index, /Energies sets \(SVE and MEE\) use custom logos/);
});
