// The Space Missions blocked-toggle prompt: a refused panel toggle is
// offered "exit the mode and turn it on" instead of a dead-end refusal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  contextLayerEnableBlockReason,
  spaceMissionsExitPrompt,
} from '../contextModePolicy.js';
import { _handleContextLayerChange } from './contextLayerChanges.js';
import {
  _exitSpaceMissionsAndEnableLayer,
  _offerSpaceMissionsExit,
} from './contextBlockPrompt.js';
import { useSceneSharingStore } from './stores/sceneSharing.js';
import { presentChoicePrompt } from './sceneSharing.js';
import { applicationPinia } from './vueRuntime.js';

const REASON = contextLayerEnableBlockReason({
  contextMode: 'space-missions',
  change: { layerId: 'osm-places', enabled: true, origin: 'user' },
  layerName: 'OSM Places',
});

const blockedToggle = (overrides = {}) => ({
  type: 'visibility-blocked',
  layerId: 'osm-places',
  enabled: true,
  origin: 'user',
  reason: REASON,
  ...overrides,
});

test('policy: a user panel toggle blocked by Space Missions earns the prompt', () => {
  assert.deepEqual(spaceMissionsExitPrompt(blockedToggle()), {
    layerId: 'osm-places',
    layer: 'OSM Places',
  });
});

test('policy: voice, disables, other refusals and other changes keep the plain refusal', () => {
  assert.equal(
    spaceMissionsExitPrompt(blockedToggle({ origin: 'voice' })),
    null,
  );
  assert.equal(
    spaceMissionsExitPrompt(blockedToggle({ enabled: false })),
    null,
  );
  assert.equal(
    spaceMissionsExitPrompt(blockedToggle({ reason: 'Data source unavailable' })),
    null,
  );
  assert.equal(
    spaceMissionsExitPrompt(blockedToggle({ type: 'visibility' })),
    null,
  );
  assert.equal(spaceMissionsExitPrompt(null), null);
});

function fakeShell(offerResult) {
  const toasts = [];
  const offers = [];
  return {
    destroyed: false,
    _userFacingContextNotificationTokens: new Set(),
    _contextSessionSnapshot: null,
    _contextModeChanging: false,
    _contextMode: 'space-missions',
    _contextModeEntering: null,
    _syncContextModeButtons() {},
    showToast(message) {
      toasts.push(message);
    },
    _offerSpaceMissionsExit(offer) {
      offers.push(offer);
      return offerResult;
    },
    toasts,
    offers,
  };
}

test('handler: a blocked toggle offers the exit prompt instead of the toast', () => {
  const shell = fakeShell(true);
  _handleContextLayerChange.call(shell, blockedToggle());
  assert.equal(shell.offers.length, 1);
  assert.equal(shell.offers[0].layerId, 'osm-places');
  assert.equal(shell.offers[0].layerName, 'OSM Places');
  assert.deepEqual(shell.toasts, []);
});

test('handler: when the prompt cannot be offered the refusal toast remains', () => {
  const shell = fakeShell(false);
  _handleContextLayerChange.call(shell, blockedToggle());
  assert.equal(shell.offers.length, 1);
  assert.deepEqual(shell.toasts, [REASON]);
});

test('handler: a blocked voice enable is never offered the prompt', () => {
  const shell = fakeShell(true);
  _handleContextLayerChange.call(shell, blockedToggle({ origin: 'voice' }));
  assert.deepEqual(shell.offers, []);
  assert.deepEqual(shell.toasts, [REASON]);
});

/** A ContextControls-shaped fake whose prompt port is the shell's real one. */
function fakeControls({ exitOk = true } = {}) {
  const calls = [];
  const controls = {
    destroyed: false,
    _contextModeChanging: false,
    _contextBlockPrompt: null,
    actions: {
      presentChoicePrompt: (spec) => presentChoicePrompt(spec),
    },
    _dataManager: {
      async setEnabled(layerId, enabled, options) {
        calls.push(['setEnabled', layerId, enabled, options]);
        return true;
      },
    },
    async setContextMode(mode, options) {
      calls.push(['setContextMode', mode, options]);
      return { ok: exitOk };
    },
    async _runUserFacingContextAction(operation) {
      return operation(Symbol('test-token'));
    },
    _offerSpaceMissionsExit,
    _exitSpaceMissionsAndEnableLayer,
  };
  return { controls, calls };
}

const dialogStore = () => useSceneSharingStore(applicationPinia());
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test.afterEach(() => {
  dialogStore().publishDialog(null);
  dialogStore().connect(null);
});

test('prompt: the dialog names the conflict and offers exit-and-enable / stay', () => {
  const { controls } = fakeControls();
  const offered = controls._offerSpaceMissionsExit({
    layerId: 'osm-places',
    layerName: 'OSM Places',
  });
  assert.equal(offered, true);
  const { dialog } = dialogStore();
  assert.equal(dialog.title, 'Turn on OSM Places?');
  const text = dialog.items.find((item) => item.kind === 'text');
  assert.equal(
    text.value,
    "You're in Space Missions mode, which isolates replay data.",
  );
  const labels = dialog.items
    .filter((item) => item.kind === 'button')
    .map((item) => item.label);
  assert.deepEqual(labels, [
    'Stay in mode',
    'Exit Space Missions and turn it on',
  ]);
  controls._contextBlockPrompt?.dispose();
});

test('prompt: choosing exit leaves the mode, then completes the toggle', async () => {
  const { controls, calls } = fakeControls();
  controls._offerSpaceMissionsExit({
    layerId: 'osm-places',
    layerName: 'OSM Places',
  });
  const store = dialogStore();
  const exitItem = store.dialog.items.find(
    (item) => item.label === 'Exit Space Missions and turn it on',
  );
  store.controls.click(exitItem.id);
  await tick();
  assert.equal(store.dialog, null, 'the prompt closes on the choice');
  assert.deepEqual(
    calls.map(([name]) => name),
    ['setContextMode', 'setEnabled'],
  );
  assert.equal(calls[0][1], 'off');
  assert.deepEqual(calls[1].slice(0, 3), ['setEnabled', 'osm-places', true]);
  assert.equal(calls[1][3].origin, 'user');
  assert.equal(
    calls[1][3].notificationToken,
    calls[0][2].notificationToken,
    'one flow, one notification token',
  );
});

test('prompt: a failed exit never enables the layer', async () => {
  const { controls, calls } = fakeControls({ exitOk: false });
  const result = await controls._exitSpaceMissionsAndEnableLayer('osm-places');
  assert.equal(result, false);
  assert.deepEqual(
    calls.map(([name]) => name),
    ['setContextMode'],
  );
});

test('prompt: choosing stay changes nothing', async () => {
  const { controls, calls } = fakeControls();
  controls._offerSpaceMissionsExit({
    layerId: 'osm-places',
    layerName: 'OSM Places',
  });
  const store = dialogStore();
  store.controls.cancel();
  await tick();
  assert.equal(store.dialog, null);
  assert.deepEqual(calls, []);
  assert.equal(controls._contextBlockPrompt, null);
});
