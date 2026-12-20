import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
test('edit order drags portfolios, no up/down arrows', () => {
  assert.match(app, /class="drag-handle" data-drag-id/);
  assert.doesNotMatch(app, /data-action="reorder"/);
  assert.doesNotMatch(css, /reorder-btns/);
  for (const ev of ['pointerdown','pointermove','pointerup','pointercancel'])
    assert.match(app, new RegExp(`addEventListener\\('${ev}'`));
  assert.match(app, /dragging-row/);
  assert.match(app, /\/api\/portfolios\/reorder/);
  assert.match(css, /\.drag-handle\{[^}]*touch-action:none/);
});
