import { nextTick } from 'vue';

const openers = new WeakMap();
const controls = 'button, a[href], input, select, textarea, summary, [tabindex], [contenteditable="true"]';

// Recompute on each Tab. Saving, changing folders and adding attachments
// can all change the set of controls while a dialog is open.
export function keepTabInside(event) {
  const panel = event.currentTarget;
  const stops = [...panel.querySelectorAll(controls)].filter((el) =>
    el.tabIndex >= 0 && !el.matches(':disabled, [inert] *') &&
    el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden'
  );
  const index = stops.indexOf(document.activeElement);
  if (!stops.length || index < 0 || (event.shiftKey ? index === 0 : index === stops.length - 1)) {
    event.preventDefault();
    (stops.at(event.shiftKey ? -1 : 0) || panel).focus();
  }
}

function onKey(event) {
  if (event.key === 'Tab') keepTabInside(event);
}

export const vDialogFocus = {
  mounted(panel) {
    const opener = document.activeElement;
    openers.set(panel, opener);
    panel.tabIndex = -1;
    panel.addEventListener('keydown', onKey);
    panel.focus({ preventScroll: true });
  },
  beforeUnmount(panel) {
    panel.removeEventListener('keydown', onKey);
    const opener = openers.get(panel);
    openers.delete(panel);
    // A success dialog may have replaced this one in the same update.
    nextTick(() => {
      if (document.activeElement !== document.body && !panel.contains(document.activeElement)) return;
      const target = opener?.isConnected && opener !== document.body && opener.getClientRects().length
        ? opener
        : document.querySelector('[data-dialog-return]');
      target?.focus({ preventScroll: true });
    });
  }
};
