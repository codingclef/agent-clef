import { escapeHtml, t } from './common.js';

// Pictures inside answers, wherever app/markdown.js put them: a click enlarges one, and one that
// cannot be loaded says why.

function openPicture({ picture, label, name }) {
  const viewer = document.getElementById('picture-viewer');
  const shown = document.getElementById('picture-large');
  shown.src = `/api/pictures/${encodeURIComponent(picture)}`;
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
  button.disabled = true;
  button.innerHTML = `🖼 ${escapeHtml(label || name)} · ${escapeHtml(t(key))}`;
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
  // The dialog fills the window, so a click next to the picture lands on the dialog itself.
  viewer.addEventListener('click', (e) => { if (e.target === viewer) viewer.close(); });
}
