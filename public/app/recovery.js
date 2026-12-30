import { api, showToast, t } from './common.js';
import { state } from './state.js';

const checking = new Set();
export function recoveryView(task) {
  const r = task.recovery;
  if (!r) return null;
  const busy = checking.has(r.id);
  return {
    badge: t(busy ? 'recover_checking' : r.ready ? 'recover_needed' : 'recover_review'),
    label: t(busy ? 'recover_before' : 'recover_' + r.reason),
    text: t(busy ? 'recover_check' : r.ready ? 'recover_description' : 'recover_manual'),
    actions: busy ? '<button class="btn btn-ack" disabled>'+t('recover_checking')+'…</button>' :
      '<button type="button" class="btn btn-wait" data-recover="dismiss">'+t('recover_skip')+'</button>'+
      '<button type="button" class="btn btn-ack" data-recover="'+(r.ready?'resume':'check')+'">'+
      t(r.ready?'recover_start':'recover_retry')+'</button>',
  };
}

export async function recover(task, action, render) {
  const r = task?.recovery;
  if (!r || checking.has(r.id)) return;
  const current=state.tasks.find(t=>t.id===task.id)?.recovery;
  if (current?.id!==r.id || current?.version!==r.version) return;
  checking.add(r.id);
  try {
    render();
    if (action==='check') {
      await api('/api/state');
    } else {
      const requestId = globalThis.crypto?.randomUUID?.() || Date.now().toString(36)+'-'+Math.random().toString(36).slice(2);
      await api('/api/tasks/'+encodeURIComponent(task.id)+'/recover', {
        method:'POST', body:JSON.stringify({id:r.id,version:r.version,requestId,dismiss:action==='dismiss'}),
      });
    }
  } catch (err) {
    showToast(err.message);
    await api('/api/state').catch(()=>{});
  } finally {
    checking.delete(r.id);
    render();
  }
}
