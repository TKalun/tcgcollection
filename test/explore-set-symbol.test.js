const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
const worker = fs.readFileSync(path.join(__dirname, '..', 'src', 'worker.js'), 'utf8');

test('Explore gallery tiles show the set symbol beside the set name', () => {
  const m = app.match(/function renderSetGallery\(\) \{[\s\S]*?\n\}/);
  assert.ok(m, 'renderSetGallery exists');
  assert.match(m[0], /class="set-tile-name">\$\{setSymbol\(s\.symbol_url\)\}<span>\$\{esc\(s\.name\)\}<\/span>/);
  // Gallery API already supplies symbol_url; no extra reads needed.
  assert.match(worker, /SELECT group_id, name, published_on, logo_url, symbol_url, set_size/);
});

test('set tile symbol is compact and missing symbols render nothing', () => {
  assert.match(css, /\.set-tile-name\{display:flex; align-items:center; gap:8px;/);
  assert.match(css, /\.set-tile-name \.set-symbol\{margin:0; flex:0 0 auto; width:28px; height:28px;/);
  assert.match(css, /\.set-tile-name \.set-symbol\{width:24px; height:24px;/);
  // setSymbol() returns '' without a URL and removes itself on load error.
  assert.match(app, /function setSymbol\(url\) \{\n  return url \? .* : '';\n\}/);
});

test('sets without a logo get a generated fallback logo tile', () => {
  assert.match(app, /function setLogoTile\(s, cls\)/);
  assert.match(app, /set-logo-fallback/);
  assert.match(app, /\$\{setLogoTile\(s, 'set-tile-logo'\)\}/);
  assert.match(app, /\$\{setLogoTile\(s, 'catalogue-set-head-logo'\)\}/);
  // Real logo load failure reveals the generated tile instead of text.
  assert.match(app, /onerror="this\.parentNode\.classList\.add\('logo-fallback'\);this\.remove\(\)"/);
  assert.match(css, /\.logo-fallback \.set-logo-fallback\{display:flex;/);
  assert.match(css, /\.set-logo-fallback strong\{font-family:Blinker,/);
});
