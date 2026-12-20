const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

test('All sets returns to gallery top (first set)', () => {
  const m = app.match(/async function backToSets\(\) \{[\s\S]*?\n\}/);
  assert.ok(m, 'backToSets exists');
  assert.match(m[0], /await loadCatalogue\(true\);[\s\S]*window\.scrollTo\(\{ top: 0 \}\);/);
});
