const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

test('Explore auto-loads more cards via IntersectionObserver sentinel', () => {
  assert.match(app, /new IntersectionObserver/);
  assert.match(app, /rootMargin: '700px 0px'/);
  assert.match(app, /id="catalogueSentinel"/);
  assert.match(app, /Loading more cards…/);
  assert.doesNotMatch(app, /state\.catalogue\.offset \+= 48/);
});

test('infinite scroll guards duplicates, stale filters and failed pages', () => {
  assert.match(app, /if \(cat\.loading \|\| cat\.loadingMore \|\| cat\.loadError/);
  assert.match(app, /generation !== cat\.generation/);
  assert.match(app, /cat\.offset \+= rawCards\.length/);
  assert.match(app, /insertAdjacentHTML\('beforeend'/);
});

test('fallback/retry button only without observer or after error', () => {
  assert.match(app, /typeof IntersectionObserver === 'undefined'/);
  assert.match(app, /Couldn’t load more cards\./);
  assert.match(html, /id="catalogueMoreRow" aria-live="polite"/);
});
