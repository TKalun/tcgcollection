import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const root = new URL("..", import.meta.url);
const app = readFileSync(new URL("public/app.js", root), "utf8");
const html = readFileSync(new URL("public/index.html", root), "utf8");

/* Extract the real camera lifecycle functions from app.js and run them
   against a mocked DOM + getUserMedia. */
function harness(getUserMedia) {
  const els = {};
  const el = (id) => els[id] ??= {
    id, hidden: false, srcObject: null, textContent: "",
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
  assert.equal(els.scanCapture.hidden, false);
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
