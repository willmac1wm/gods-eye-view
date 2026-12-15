import { t } from '../i18n/index.js';
import { useSceneSharingStore } from './stores/sceneSharing.js';
import { applicationPinia } from './vueRuntime.js';

let dialogCount = 0;

/**
 * Small owned modal for scene authoring and import review; text never becomes
 * markup. The dialog is presented through the scene sharing store and drawn
 * by SceneDialog.vue; the returned builder adds its lines, fields and buttons
 * in order. Body content comes first, then the status line, then the footer
 * row, which starts with Cancel.
 * @param {string} title
 * @param {() => void} onClose Cancel, Escape.
 * @param {object} [store] The scene sharing store to present through.
 * @param {object} [options]
 * @param {string} [options.cancelLabel] Words for the opening footer button
 *   (the one that closes without acting). 'Cancel' unless the dialog's own
 *   vocabulary says plainer what staying means, e.g. 'Stay in mode'.
 */
export function createSceneDialog(
  title,
  onClose,
  store = useSceneSharingStore(applicationPinia()),
  { cancelLabel = null } = {},
) {
  const id = ++dialogCount;
  const items = [];
  const actions = new Map();
  let status = '',
    statusSeq = 0,
    nextItem = 0,
    disposed = false;
  const controls = {
    click(itemId) {
      const item = items.find((entry) => entry.id === itemId);
      if (!disposed && !item?.disabled) actions.get(itemId)?.();
    },
    setValue(itemId, value) {
      const item = items.find((entry) => entry.id === itemId);
      if (item) item.value = value;
    },
    setFiles(itemId, files) {
      const item = items.find((entry) => entry.id === itemId);
      if (!item) return;
      item.files = [...files];
      publish();
    },
    cancel() {
      if (!disposed) onClose();
    },
  };
  function publish() {
    if (disposed || store.controls !== controls) return;
    store.publishDialog({
      id,
      title,
      items: items.map((item) => ({ ...item })),
      status,
      statusSeq,
    });
  }
  function add(item) {
    items.push({ id: nextItem++, ...item });
    publish();
    return items.at(-1);
  }
  function text(value) {
    add({ kind: 'text', place: 'body', value });
  }
  /**
   * @param {string} label
   * @param {() => void} fn
   * @param {object} [options]
   * @param {'body'|'footer'} [options.place]
   * @param {string} [options.hook] A data attribute name, e.g.
   *   'data-director-apply-import', for automation to find the button by.
   * @returns {{disabled: boolean}}
   */
  function button(label, fn, { place = 'footer', hook, autofocus } = {}) {
    const item = add({
      kind: 'button',
      place,
      label,
      disabled: false,
      hook,
      autofocus,
    });
    actions.set(item.id, fn);
    return {
      get disabled() {
        return item.disabled;
      },
      set disabled(value) {
        item.disabled = Boolean(value);
        publish();
      },
    };
  }
  /**
   * @param {string} label
   * @param {string} value
   * @param {object} [options]
   * @param {string} [options.type]
   * @param {boolean} [options.multiline]
   * @param {boolean} [options.multiple] File inputs: several files.
   * @param {boolean} [options.directory] File inputs: a whole folder.
   * @returns {{value: string, readonly files: File[]}}
   */
  function input(
    label,
    value,
    { type = 'text', multiline = false, multiple, directory } = {},
  ) {
    const item = add({
      kind: 'input',
      place: 'body',
      label,
      value,
      type: multiline ? null : type,
      multiline,
      multiple: Boolean(multiple),
      directory: Boolean(directory),
      files: [],
    });
    return {
      get value() {
        return item.value;
      },
      set value(next) {
        item.value = next;
        publish();
      },
      get files() {
        return item.files;
      },
    };
  }
  function setStatus(value) {
    status = value;
    statusSeq++;
    publish();
  }
  store.connect(controls);
  // The dismissive choice takes the opening focus, as the first control drawn.
  button(cancelLabel ?? t('Cancel'), onClose, { autofocus: true });
  return {
    text,
    button,
    input,
    setStatus,
    dispose() {
      if (disposed) return;
      if (store.controls === controls) {
        store.connect(null);
        store.publishDialog(null);
      }
      disposed = true;
    },
  };
}

/**
 * A two-choice question over the same modal: a message, a dismissive
 * choice that closes without acting, and one action choice. For questions
 * whose owner is not scene authoring — e.g. ContextControls asking whether
 * to leave Space Missions to complete a refused layer toggle.
 * @param {object} spec
 * @param {string} spec.title Dialog heading.
 * @param {string} [spec.message] Body line naming the situation.
 * @param {string} spec.dismissLabel The close-without-acting choice.
 * @param {string} spec.actionLabel The acting choice.
 * @param {() => void} [spec.onAction] Runs after the prompt closes.
 * @param {() => void} [spec.onClosed] Runs once, however the prompt closed.
 * @returns {{dispose: () => void}} Handle; dispose withdraws the prompt.
 */
export function presentChoicePrompt({
  title,
  message,
  dismissLabel,
  actionLabel,
  onAction,
  onClosed,
}) {
  let dialog = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    dialog?.dispose();
    onClosed?.();
  };
  dialog = createSceneDialog(title, close, undefined, {
    cancelLabel: dismissLabel,
  });
  if (message) dialog.text(message);
  dialog.button(actionLabel, () => {
    close();
    onAction?.();
  });
  return { dispose: close };
}

/**
 * Offer the EDIT DETAILS / SHARE SCENE bar beside the scene panel's file
 * controls; the returned function withdraws it, unless another owner has
 * offered its own since.
 */
export function mountSceneSharing(
  { edit, share },
  store = useSceneSharingStore(applicationPinia()),
) {
  const actions = { edit, share };
  store.offerToolbar(actions);
  return () => {
    if (store.toolbar === actions) store.offerToolbar(null);
  };
}
