const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const info = html.slice(html.indexOf('id="infoPage"'), html.indexOf('</main>'));

test('Info describes current Raw, Scan, Explore and Market behaviour', () => {
  for (const text of [
    'Raw (Holofoil)',
    'Price-history graphs follow the default finish only',
    'Tap anywhere on a match row to choose it',
    'Also: Reverse Holofoil',
    'keeps the sharpest of several frames',
    'card number and set symbol/code separately',
    'More cards load automatically as you reach the bottom',
    '← All sets returns to the first set',
    'singles priced $5+',
    'dated snapshot (Dec 8–9, 2026)',
  ]) assert.ok(info.includes(text), text);
});

test('Info has no stale beta/sample or sealed-market wording', () => {
  assert.doesNotMatch(info, /\bbeta\b|\bsample\b|singles and sealed market/i);
});

test('Info keeps required source and licence credits', () => {
  for (const text of ['TCGCSV', 'CardCorpus', 'CC BY 4.0', 'opencollect', 'ONNX Runtime Web', 'Tesseract.js']) {
    assert.ok(info.includes(text), text);
  }
});
