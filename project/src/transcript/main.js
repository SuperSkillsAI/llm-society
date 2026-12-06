// Entry point for /transcript.html. The viewer only mounts when an operator token is known,
// either from ?token= on this visit or from an earlier visit (api.js keeps it in localStorage).
import { createTranscriptView } from './view.js';
import { getConfig } from './api.js';

const app = document.getElementById('app');

if (app) {
  if (getConfig().token) {
    createTranscriptView(app);
  } else {
    const note = document.createElement('p');
    note.style.padding = '16px';
    note.textContent = 'Open this page with ?token=<operator token> once.';
    app.replaceChildren(note);
  }
}
