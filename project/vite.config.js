// Vite config for the viewer and its two operator pages. features.html is a private demo and editor.html (the map
// editor) is dev-only: neither is built.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const page = (name) => fileURLToPath(new URL(`./${name}`, import.meta.url));
const SRC = fileURLToPath(new URL('./src/', import.meta.url));
const HISTORY_KEEP = 40;   // older saved maps kept in src/map-history

// The map editor's endpoint: GET /__editor/map reads src/manifest.json; POST writes it and src/layout.json (the
// manifest's layout), after copying the current map into src/map-history/. Only the dev server has it.
function mapEditorApi() {
  return {
    name: 'map-editor-api',
    configureServer(server) {
      server.middlewares.use('/__editor/map', (req, res) => {
        const reply = (code, body) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); };
        const manifestFile = path.join(SRC, 'manifest.json'), layoutFile = path.join(SRC, 'layout.json');
        if (req.method === 'GET') {
          res.setHeader('Content-Type', 'application/json');
          res.end(fs.readFileSync(manifestFile, 'utf8'));
          return;
        }
        if (req.method !== 'POST') return reply(405, { ok: false, error: 'GET or POST only' });
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          let m;
          try { m = JSON.parse(body); } catch { return reply(400, { ok: false, error: 'not JSON' }); }
          if (!m || !Array.isArray(m.zones) || !m.layout || !m.road || !m.spawn) return reply(400, { ok: false, error: 'that is not a whole map' });
          try {
            const dir = path.join(SRC, 'map-history');
            fs.mkdirSync(dir, { recursive: true });
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            fs.copyFileSync(manifestFile, path.join(dir, `manifest-${stamp}.json`));
            const old = fs.readdirSync(dir).filter((f) => f.startsWith('manifest-')).sort();
            for (const f of old.slice(0, Math.max(0, old.length - HISTORY_KEEP))) fs.unlinkSync(path.join(dir, f));
            // write to temp files first, then rename, so the sim never reads half a map
            fs.writeFileSync(`${manifestFile}.tmp`, JSON.stringify(m, null, 1));
            fs.writeFileSync(`${layoutFile}.tmp`, JSON.stringify(m.layout, null, 1));
            fs.renameSync(`${manifestFile}.tmp`, manifestFile);
            fs.renameSync(`${layoutFile}.tmp`, layoutFile);
            reply(200, { ok: true, backup: `map-history/manifest-${stamp}.json` });
          } catch (e) {
            reply(500, { ok: false, error: e.message });
          }
        });
      });
    },
  };
}

export default defineConfig({
  plugins: [mapEditorApi()],
  server: { host: '127.0.0.1', port: 5190, watch: { ignored: ['**/src/map-history/**'] } },
  build: {
    target: 'es2022',
    rollupOptions: {
      input: {
        main: page('index.html'),
        transcript: page('transcript.html'),
        ops: page('ops.html'),
      },
    },
  },
});
