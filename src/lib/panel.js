import { tick } from 'svelte';

/** For a panel that opens further down the page (the player, the list of releases):
 *  bring it into view and focus, close it with Escape, and give focus back after. */
export function panel(node, { onclose, block = 'start', focus = node }) {
  const opener = document.activeElement;
  node.tabIndex = -1;
  node.scrollIntoView({ behavior: 'smooth', block });
  (typeof focus === 'string' ? node.querySelector(focus) : focus)?.focus({ preventScroll: true });
  const keydown = (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || document.fullscreenElement || document.querySelector('dialog[open]')) return;
    e.preventDefault();
    onclose();
  };
  document.addEventListener('keydown', keydown);
  return {
    destroy() {
      document.removeEventListener('keydown', keydown);
      // The button that opened it may have become another one ("Download" -> "Cancel").
      tick().then(() => (opener?.isConnected && opener !== document.body ? opener : document.querySelector('.cta button, .cta a'))?.focus({ preventScroll: true }));
    }
  };
}
