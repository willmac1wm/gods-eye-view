import { t } from '../i18n/index.js';

/**
 * The Space Missions refusal used to end at a toast: the mode isolates
 * replay data, so the toggle did nothing and the sentence said why. A
 * dead-end is the wrong shape for a person standing at a switch — the UI
 * asks instead. The prompt names the conflict and offers the one action
 * that resolves it: leave the mode and complete the toggle the person
 * asked for, in a single flow, or stay and change nothing.
 *
 * Presentation goes through the shell's choice-prompt port (the shared
 * modal in sceneSharing.js): ContextControls owns no dialog code, and a
 * shell without the port leaves the refusal toast as the answer.
 */
export function _offerSpaceMissionsExit({ layerId, layerName }) {
  if (this.destroyed || !this._dataManager || this._contextModeChanging)
    return false;
  const present = this.actions?.presentChoicePrompt;
  if (typeof present !== 'function') return false;
  this._contextBlockPrompt?.dispose();
  this._contextBlockPrompt = null;
  const prompt = present({
    title: t('Turn on {layer}?', { layer: layerName }),
    message: t("You're in Space Missions mode, which isolates replay data."),
    dismissLabel: t('Stay in mode'),
    actionLabel: t('Exit Space Missions and turn it on'),
    onAction: () => {
      void this._exitSpaceMissionsAndEnableLayer(layerId);
    },
    onClosed: () => {
      if (this._contextBlockPrompt === prompt) this._contextBlockPrompt = null;
    },
  });
  if (!prompt) return false;
  this._contextBlockPrompt = prompt;
  return true;
}

/**
 * Leave Space Missions, then complete the toggle that was refused. Exit
 * restores the pre-entry layer set first; the requested layer is enabled
 * after, on top of the restored set, under the same user-facing
 * notification token so the whole flow announces at most once.
 * @param {string} layerId The layer whose blocked enable started this.
 * @returns {Promise<boolean>} Whether the layer ended up enabled.
 */
export async function _exitSpaceMissionsAndEnableLayer(layerId) {
  if (this.destroyed || !this._dataManager) return false;
  return this._runUserFacingContextAction(async (notificationToken) => {
    const result = await this.setContextMode('off', { notificationToken });
    if (!result?.ok) return false;
    return this._dataManager.setEnabled(layerId, true, {
      origin: 'user',
      notificationToken,
    });
  }, t('Could not exit Space Missions, so the layer stayed off'));
}
