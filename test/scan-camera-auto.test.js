import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const root = new URL("..", import.meta.url);
const app = readFileSync(new URL("public/app.js", root), "utf8");
const html = readFileSync(new URL("public/index.html", root), "utf8");
const css = readFileSync(new URL("public/styles.css", root), "utf8");

/* Extract the real camera lifecycle functions from app.js and run them
   against a mocked DOM + getUserMedia. */
function harness(getUserMedia) {
  const els = {};
  const el = (id) => els[id] ??= {
    id, hidden: false, srcObject: null, textContent: "", disabled: false,
    classList: { _s: new Set(), toggle(c, on) { on ? this._s.add(c) : this._s.delete(c); }, contains(c) { return this._s.has(c); } },
    setAttribute() {}, play: async () => {},
  };
  const statuses = [];
  const sandbox = {
    console,
    document: { body: { dataset: { page: "scan" } } },
    navigator: { mediaDevices: { getUserMedia } },
    state: {
      user: {}, cameraStream: null, cameraTrack: null, cameraTorchOn: false,
      sharpnessTimer: null, cameraStarting: false, cameraStartToken: null,
      cameraAutoOff: false,
    },
    $: el,
    scanStatus: (m) => statuses.push(m),
    cameraFocusHint: () => "focus hint",
    startSharpnessMeter() {}, stopSharpnessMeter() {},
  };
  vm.createContext(sandbox);
  const start = app.indexOf("async function startCamera");
  const end = app.indexOf("/* Tap-to-focus");
  assert.ok(start > 0 && end > start, "camera functions found in app.js");
  vm.runInContext(app.slice(start, end), sandbox);
  return { sandbox, els, statuses };
}
function fakeStream() {
  const track = {
    stopped: false, stop() { this.stopped = true; },
    getCapabilities: () => ({}), getSettings: () => ({ width: 1920, height: 1080 }),
  };
  return { track, getTracks: () => [track], getVideoTracks: () => [track] };
}
const tick = () => new Promise((r) => setImmediate(r));

test("entering Scan auto-starts camera once; leaving stops tracks", async () => {
  let calls = 0; const stream = fakeStream();
  const { sandbox, els } = harness(async () => { calls++; return stream; });
  sandbox.autoStartCamera();
  sandbox.autoStartCamera(); // re-render / double route: no double-start
  await tick(); await tick();
  assert.equal(calls, 1);
  assert.equal(sandbox.state.cameraStream, stream);
  assert.equal(els.scanCameraControls.hidden, false);
  sandbox.leaveScanCamera();
  assert.equal(stream.track.stopped, true);
  assert.equal(sandbox.state.cameraStream, null);
  assert.equal(els.scanStartCamera.hidden, false);
});

test("Cancel camera is respected until next Scan entry or manual Open", async () => {
  let calls = 0;
  const { sandbox } = harness(async () => { calls++; return fakeStream(); });
  sandbox.autoStartCamera(); await tick(); await tick();
  assert.equal(calls, 1);
  sandbox.cancelCamera();
  sandbox.autoStartCamera(); await tick();
  assert.equal(calls, 1, "no immediate reopen after Cancel");
  sandbox.leaveScanCamera(); // leave + re-enter
  sandbox.document.body.dataset.page = "scan";
  sandbox.autoStartCamera(); await tick(); await tick();
  assert.equal(calls, 2, "auto-opens again on next entry");
  sandbox.cancelCamera();
  await sandbox.startCamera(); // manual Open camera tap
  assert.equal(calls, 3);
});

test("permission denied: one attempt, fallback buttons, no retry loop", async () => {
  let calls = 0;
  const denied = Object.assign(new Error("denied"), { name: "NotAllowedError" });
  const { sandbox, els, statuses } = harness(async () => { calls++; throw denied; });
  sandbox.autoStartCamera(); await tick(); await tick();
  assert.equal(calls, 1, "no fallback re-prompt after denial");
  assert.equal(els.scanStartCamera.hidden, false, "Open camera fallback visible");
  assert.match(statuses.at(-1), /Use phone camera app or Upload a photo/);
  sandbox.autoStartCamera(); await tick();
  assert.equal(calls, 1, "auto-start does not retry this visit");
});

test("rapid page switch: late getUserMedia stream is stopped, not shown", async () => {
  let resolve; const stream = fakeStream();
  const { sandbox } = harness(() => new Promise((r) => { resolve = r; }));
  sandbox.autoStartCamera();
  sandbox.document.body.dataset.page = "lists";
  sandbox.leaveScanCamera();
  resolve(stream); await tick(); await tick();
  assert.equal(stream.track.stopped, true);
  assert.equal(sandbox.state.cameraStream, null);
});

test("route wiring: Scan entry auto-starts, leaving stops, album untouched", () => {
  assert.match(app, /if \(page === 'scan'\) \{ renderScanAlbum\(\); ensureScanIndex\(\); autoStartCamera\(\); \}/);
  assert.match(app, /if \(page !== 'scan'\) leaveScanCamera\(\);/);
  assert.match(app, /\$\('scanStopCamera'\)\.addEventListener\('click', cancelCamera\);/);
  assert.doesNotMatch(app.slice(app.indexOf("function autoStartCamera"), app.indexOf("/* Tap-to-focus")), /state\.scan = \[\]/);
  assert.match(html, /Camera opens automatically/);
});

test("camera controls: torch left, circle shutter centre, cancel right (mockup v4)", () => {
  const row = html.slice(html.indexOf('id="scanCameraControls"'), html.indexOf('id="scanCameraAppBtn"'));
  assert.ok(row.indexOf('id="scanTorch"') < row.indexOf('id="scanCapture"'));
  assert.ok(row.indexOf('id="scanCapture"') < row.indexOf('id="scanStopCamera"'));
  assert.match(row, /aria-label="Torch"/);
  assert.match(row, /aria-label="Cancel camera"/);
  // Shutter: icon only, no text label, aria-label carries the name.
  assert.match(row, /class="scan-capture-btn" id="scanCapture" aria-label="Take photo"[^>]*><svg/);
  assert.doesNotMatch(row, /<span>Take photo<\/span>/);
  // Torch icon is a drawn SVG flashlight, not an emoji.
  assert.doesNotMatch(row, /🔦/);
  assert.match(css, /\.scan-camera-controls\{display:flex; align-items:center; justify-content:space-between;/);
  assert.match(css, /\.scan-actions \.scan-icon-btn\{flex:0 0 48px; flex-shrink:0; width:48px; height:48px; min-height:48px;\n  aspect-ratio:1; box-sizing:border-box;/);
  assert.match(css, /background:#3a3a3c; color:#c7c7cc/);
  assert.match(css, /\.scan-actions \.scan-capture-btn\{flex:0 0 80px; flex-shrink:0; width:80px; height:80px; min-height:80px;\n  aspect-ratio:1; box-sizing:border-box;/);
  // Mobile regression (Thomas 2026-12-18: shutter oval on mobile): the
  // phone media query must not let the shutter grow (was flex:1 1 auto).
  assert.match(css, /\.scan-actions \.scan-capture-btn\{flex:0 0 80px; flex-shrink:0\}/);
  assert.doesNotMatch(css, /\.scan-capture-btn\{flex:1/);
  assert.match(css, /\.scan-actions \.scan-icon-btn\{flex:0 0 48px; flex-shrink:0\}/);
  assert.match(css, /border:3px solid #000; outline:3px solid #ffd400; outline-offset:-9px;/);
  assert.match(css, /background:#ffd400; color:#000;/);
  assert.match(css, /box-shadow:0 0 0 3px #ffd400/);
  assert.match(css, /\.scan-capture-btn svg\{width:36px; height:36px;/);
  // Open camera: wide pill in the site selection gradient.
  assert.match(html, /scan-open-btn[\s\S]*?<svg[\s\S]*?<span>Open camera<\/span>/);
  assert.match(css, /\.scan-actions \.scan-open-btn\{flex:1 1 auto; min-height:56px; border-radius:999px;/);
  assert.match(css, /\.scan-open-btn\{[\s\S]*?background:var\(--selection-bg\);[\s\S]*?color:var\(--selection-ink\);/);
  assert.match(css, /\.scan-actions \.scan-open-btn:hover\{background:var\(--selection-bg-hover\)\}/);
  assert.match(css, /#scanTorch\[aria-pressed="true"\]\{background:var\(--accent\); color:#000\}/);
  assert.match(css, /\.scan-icon-btn\.scan-btn-invisible\{visibility:hidden\}/);
  assert.match(app, /torchBtn\.classList\.toggle\('scan-btn-invisible', !caps\.torch\)/);
});
