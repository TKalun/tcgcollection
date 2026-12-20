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
  assert.match(lib, /24382: "\/set-logos\/sve\.svg\?v=2"/);
  assert.match(lib, /24461: "\/set-logos\/mee\.svg"/);
  for (const name of ['sve', 'mee']) {
    const svg = fs.readFileSync(path.join(root, 'public/set-logos', `${name}.svg`), 'utf8');
    assert.match(svg, /^<svg /);
    assert.match(svg, /data:image\/jpeg;base64,/);
    assert.ok(svg.length > 50000, `${name}.svg carries the composite image`);
    // SVG served as <img> must be well-formed XML: a raw & (e.g.
    // "Scarlet & Violet" in the aria-label) makes browsers refuse to
    // render it, silently falling back to the generated tile.
    assert.doesNotMatch(svg, /&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/,
      `${name}.svg has no unescaped ampersand`);
  }
  const builder = fs.readFileSync(
    path.join(root, 'scripts/build-energy-logos.py'), 'utf8');
  assert.match(builder, /quoteattr\(spec\["label"\]\)/);
});

test('Worker overrides logo_url and ingest records custom source', () => {
  assert.match(worker, /CUSTOM_SET_LOGOS\[x\.group_id\]/);
  assert.match(ingest, /logoSource = "custom"/);
  assert.match(index, /Energies sets \(SVE and MEE\) use custom logos/);
});
