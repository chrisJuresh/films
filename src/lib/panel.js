import { tick } from 'svelte';

/** For a panel that opens further down the page (the player, the list of releases):
 *  bring it into view and focus, close it with Escape, and give focus back after.
 *  `quiet`: it was there when the page opened, so leave the view and the focus alone. */
export function panel(node, { onclose, block = 'start', focus = node, quiet = false }) {
  const opener = document.activeElement;
  node.tabIndex = -1;
  if (!quiet) {
    node.scrollIntoView({ behavior: 'smooth', block });
    (typeof focus === 'string' ? node.querySelector(focus) : focus)?.focus({ preventScroll: true });
  }
  const keydown = (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || document.fullscreenElement || document.querySelector('dialog[open]')) return;
    if (quiet && !node.contains(document.activeElement)) return;   // Escape was meant for something else
    e.preventDefault();
    onclose();
  };
  document.addEventListener('keydown', keydown);
  return {
    destroy() {
      document.removeEventListener('keydown', keydown);
      // The button that opened it may have become another one ("Download" -> "Cancel").
      tick().then(() => (quiet && document.activeElement !== document.body) || (opener?.isConnected && opener !== document.body ? opener : document.querySelector('.cta button, .cta a'))?.focus({ preventScroll: true }));
    }
  };
}
