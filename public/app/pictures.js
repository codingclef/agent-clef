import { escapeHtml, t } from './common.js';

// Pictures inside answers, wherever app/markdown.js put them: a click enlarges one, and one that
// cannot be loaded says why.

function openPicture({ picture, label, name }) {
  const viewer = document.getElementById('picture-viewer');
  const shown = document.getElementById('picture-large');
  shown.src = picture;
  shown.alt = label || name;
  document.getElementById('picture-name').textContent = label && label !== name ? `${label} · ${name}` : name;
  if (!viewer.open) viewer.showModal(); // it takes the focus and gives it back when closed, also with Esc
}

async function explain(button) {
  let status = 0;
  try { ({ status } = await fetch(button.querySelector('img').src)); } catch { /* the server is away */ }
  const key = status === 410 ? 'picture_gone' : [403, 413, 415].includes(status) ? 'picture_unsupported' : 'picture_failed';
  const { label, name } = button.dataset;
  button.className = 'pic-gone';
  // Not disabled, which would take the focus away from a reader who is here.
  button.removeAttribute('data-picture');
  button.setAttribute('aria-disabled', 'true');
  button.innerHTML = `🖼 ${escapeHtml(label || name)} · ${escapeHtml(t(key))}`;
}

/** Closes a dialog on a click next to its content, but not when text was selected up to there. */
export function closeOnClickBeside(dialog) {
  let pressed = null;
  dialog.addEventListener('mousedown', (e) => { pressed = e.target; });
  dialog.addEventListener('click', (e) => { if (e.target === dialog && pressed === dialog) dialog.close(); });
}

/** The browser gives the focus back to what opened a dialog. After a refresh that is gone. */
export function keepFocus(dialog) {
  dialog.addEventListener('close', () => {
    // At this moment the focus may still be reported on a button of the closed dialog.
    const focused = document.activeElement;
    if (focused && focused !== document.body && !focused.closest(`#${dialog.id}`)) return;
    const inDocument = document.getElementById('document-viewer')?.open && document.getElementById('btn-close-document');
    const conversation = document.getElementById('conversation-modal');
    (inDocument || document.getElementById(conversation.classList.contains('hidden') ? 'btn-close-drawer' : 'btn-close-conversation'))?.focus();
  });
}

export function initPictures() {
  const viewer = document.getElementById('picture-viewer');
  document.body.addEventListener('click', (e) => {
    const button = e.target.closest?.('[data-picture]');
    if (button) openPicture(button.dataset);
  });
  // Loading errors do not bubble, so they are caught on the way down.
  document.body.addEventListener('error', (e) => {
    const button = e.target.closest?.('.pic');
    if (button) explain(button);
  }, true);
  document.getElementById('btn-close-picture').addEventListener('click', () => viewer.close());
  closeOnClickBeside(viewer);
  keepFocus(viewer);
}
