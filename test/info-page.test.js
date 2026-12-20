const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const info = html.slice(html.indexOf('id="infoPage"'), html.indexOf('</main>'));

test('Info describes current Raw, app scanning, Explore and Market behaviour', () => {
  for (const text of [
    'Raw (Holofoil)',
    'Price-history graphs follow the default finish only',
    'Scanning</strong> lives in the Kalun TCG Android app',
    'website does not download scanner data',
    'photos stay on your phone',
    'printed card number and set symbol/code',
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
  for (const text of ['TCGCSV', 'CardCorpus', 'CC BY 4.0', 'opencollect', 'ONNX Runtime', 'Tesseract']) {
    assert.ok(info.includes(text), text);
  }
});
