import { execFile } from 'node:child_process';

function escapeAppleScript(str) {
  return String(str ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, ' ')
    .slice(0, 180);
}

/**
 * Send a native macOS notification via osascript.
 * No-ops gracefully on non-macOS platforms.
 */
export function sendMacNotification({ title = 'AgentClef', subtitle = '', message = '' }) {
  if (process.platform !== 'darwin') {
    return Promise.resolve({ sent: false, reason: 'non-darwin' });
  }

  // Test servers simulate failures; those must not reach the developer's notification center.
  if (process.env.AGENTCLEF_NOTIFY === 'off') {
    return Promise.resolve({ sent: false, reason: 'disabled' });
  }

  const safeTitle = escapeAppleScript(title);
  const safeSubtitle = escapeAppleScript(subtitle);
  const safeMessage = escapeAppleScript(message);

  const script = safeSubtitle
    ? `display notification "${safeMessage}" with title "${safeTitle}" subtitle "${safeSubtitle}" sound name "Glass"`
    : `display notification "${safeMessage}" with title "${safeTitle}" sound name "Glass"`;

  return new Promise((resolve) => {
    execFile('osascript', ['-e', script], { timeout: 3000 }, (err) => {
      if (err) {
        resolve({ sent: false, reason: err.message });
      } else {
        resolve({ sent: true });
      }
    });
  });
}
