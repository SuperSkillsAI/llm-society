// Entry for /ops.html. Without an operator token there is nothing to show, so the page says how to
// open it once; with one, it mounts the operator view.
import { getConfig } from '../transcript/api.js';
import { createOpsView } from './opsView.js';

const app = document.getElementById('app');

if (!getConfig().token) {
  const note = document.createElement('p');
  note.style.cssText = 'font:15px -apple-system,sans-serif;padding:16px;';
  note.textContent = 'Open this page with ?token=<operator token> once.';
  app.appendChild(note);
} else {
  createOpsView(app);
}
