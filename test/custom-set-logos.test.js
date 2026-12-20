const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const lib = fs.readFileSync(path.join(root, 'src/lib.js'), 'utf8');
const index = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const builder = fs.readFileSync(
  path.join(root, 'scripts/build-custom-set-logos.py'), 'utf8');

function customLogos() {
  const block = lib.match(/export const CUSTOM_SET_LOGOS = \{([\s\S]*?)\n\};/);
  assert.ok(block, 'CUSTOM_SET_LOGOS block exists');
  return [...block[1].matchAll(/^\s+(\d+): "(\/set-logos\/[^"]+)"/gm)]
    .map((m) => ({ gid: Number(m[1]), url: m[2] }));
}

test('every logo-less set except two future sets has a custom logo', () => {
  const logos = customLogos();
  // 38 groups had no TCGdex/CardCorpus logo; SVE/MEE Energies plus 34
  // here. ME07: Flowing Fists (24955) and First Partner Collection
  // 2026 (24584) stay unmapped so official logos can land at release.
  assert.equal(logos.length, 36);
  const gids = new Set(logos.map((x) => x.gid));
  assert.ok(!gids.has(24955) && !gids.has(24584));
  for (const { url } of logos) {
    const file = path.join(root, 'public', url.split('?')[0]);
    const svg = fs.readFileSync(file, 'utf8');
    assert.match(svg, /^<svg /, url);
    assert.match(svg, /data:image\/jpeg;base64,/, url);
    assert.ok(svg.length > 40000, `${url} carries the composite image`);
    // SVG served as <img> must be well-formed XML: a raw & in the
    // aria-label makes browsers refuse to render it (SVE bug).
    assert.doesNotMatch(svg, /&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/,
      `${url} has no unescaped ampersand`);
  }
});

test('builder escapes labels and Info describes custom logos', () => {
  assert.match(builder, /quoteattr\(label\)/);
  assert.match(index, /Sets with no logo artwork use custom logos generated for this site/);
  assert.match(index, /not official set artwork/);
});
