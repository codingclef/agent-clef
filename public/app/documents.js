import { api, escapeHtml, t } from './common.js';
import { answerHtml } from './markdown.js';

// The window with a document that an agent wrote for the user. It only shows it.

let request = 0;

async function openDocument(id) {
  const viewer = document.getElementById('document-viewer');
  const body = document.getElementById('document-body');
  const current = ++request;
  const say = (key) => { body.innerHTML = `<div class="conversation-empty" role="status">${escapeHtml(t(key))}</div>`; };
  const head = (title, name) => {
    document.getElementById('document-title').textContent = title;
    document.getElementById('document-subtitle').textContent = name ? t('document_subtitle', { name }) : '';
  };
  head('', '');
  say('document_loading');
  if (!viewer.open) viewer.showModal();
  try {
    const { title, name, text, pictures } = await api(`/api/documents/${encodeURIComponent(id)}`);
    if (current !== request) return;
    head(title || name, name);
    body.innerHTML = answerHtml(text, pictures);
    body.scrollTop = 0;
  } catch (err) {
    if (current === request) say(err.code === 'gone' ? 'picture_gone' : 'document_failed');
  }
}

export function initDocuments() {
  const viewer = document.getElementById('document-viewer');
  document.body.addEventListener('click', (e) => {
    const button = e.target.closest?.('[data-document]');
    if (button) openDocument(button.dataset.document);
  });
  document.getElementById('btn-close-document').addEventListener('click', () => viewer.close());
  viewer.addEventListener('click', (e) => { if (e.target === viewer) viewer.close(); });
  viewer.addEventListener('close', () => { request++; });
}
