// Local synthetic fixtures only. No production proxy or credentials.
// Run: PORT=4173 node scripts/preview-errors.js, then open /admin/errors.
// Add ?scenario=empty|offline|loading|history|nologs to any page to see the other states.
// Also serves Admin › Logs (/admin/logs) from synthetic records.
const express = require('express');
const fs = require('node:fs');
const { setTimeout } = require('node:timers');
const path = require('node:path');
const { errorFixture, issuesResponse, setIssueStates, correlationResponse, historyEntries } = require('./fixtures/error-issues');
const { logsFixture, logsAnswer } = require('./fixtures/logs');
const app = express();
const root = path.resolve(__dirname, '../public');
const port = Number(process.env.PORT) || 4173;
const oid = n => '65f0c0de' + String(n).padStart(16, '0');
const repos = ['neurips-2026-a91f', 'icse27-replication', 'anon-7c2e0b', 'eval-harness-3d1c'];
const users = [oid(1), oid(2)];
const names = { users: { [oid(1)]: 'alice-l', [oid(2)]: 'tmorris' }, repos: {} };
repos.forEach((repoId, i) => { names.repos[repoId] = { ownerId: users[i % 2], owner: names.users[users[i % 2]], source: ['acme-lab/diffusion-bench', 'tmorris/flaky-tests', 'acme-lab/eval-harness', 'tmorris/eval'][i], status: 'ready' }; });
const fixture = errorFixture({ repos, users, owners: Object.fromEntries(repos.map((repoId, i) => [repoId, users[i % 2]])) });
let historyCleared = false;
const states = new Map();
// Rebuilt each minute so the newest synthetic records stay recent and Live mode has rows to tail.
let logCache = { at: 0, rows: [] };
const logRows = () => { if (Date.now() - logCache.at > 60000) logCache = { at: Date.now(), rows: logsFixture(fixture) }; return logCache.rows; };
app.use(express.json());
app.use('/api', async (req, res) => {
  const scenario = new URL(req.headers.referer || 'http://localhost').searchParams.get('scenario') || '';
  if (scenario === 'loading') await new Promise(resolve => setTimeout(resolve, 20000));
  const now = new Date().toISOString();
  if (req.path === '/user') return res.json({ username: 'Synthetic preview', isAdmin: true, status: 'ready' });
  if (req.path === '/user/default') return res.json({ options: {}, terms: [] });
  if (scenario === 'offline' && req.path.startsWith('/admin/errors')) return res.status(503).json({});
  if (req.path === '/__preview/states' && req.method === 'DELETE') { states.clear(); return res.json({ ok: true }); }
  if (req.path === '/admin/errors/issues') return res.json(issuesResponse(fixture, req.query, { scenario, names, states }));
  const single = req.path.match(/^\/admin\/errors\/issues\/([^/]+)\/state$/);
  if ((single && req.method === 'PUT') || (req.path === '/admin/errors/issues/state' && req.method === 'POST')) { const [status, body] = setIssueStates(states, req.body, single?.[1]); return res.status(status).json(body); }
  const logKind = req.path.match(/^\/admin\/logs\/(query|hits|facets)$/)?.[1];
  if (logKind) { const answer = logsAnswer(logKind, req.query, logRows(), { scenario }); res.setHeader('Cache-Control', 'no-store'); return answer ? res.json(answer) : res.status(400).json({ error: 'invalid_request' }); }
  if (req.path === '/admin/errors/correlation') return res.json(correlationResponse(fixture, req.query));
  if (req.path === '/admin/errors/investigation') return res.json({ state: 'ready', window: req.query.window || '1h', groups: [], telemetry: { missing: [], instances: [{ service: 'api', instance: 'synthetic-api', last: now, dropped: 0 }], collector: { state: 'reachable', dropped: 0 } } });
  if (req.path === '/admin/errors/stats') return res.json({ available: true, last24h: 34, prev24h: 20, severity: { error: 29, warn: 5, info: 0 }, unique: { error: 3, warn: 1, info: 0 }, buckets: [], dropped: 0 });
  if (req.path === '/admin/errors' && req.method === 'DELETE') { historyCleared = true; return res.json({ ok: true }); }
  if (req.path === '/admin/errors') { const entries = historyCleared ? [] : historyEntries(fixture); return res.json({ available: true, redisCollecting: true, total: entries.length, max: 5000, entries }); }
  return res.json([]);
});
app.use((req, res, next) => { req.url = req.url.replace(/\.[a-f0-9]{10}\.min\./, '.min.'); next(); });
app.use(express.static(root, { index: false }));
app.get('/{*path}', (req, res) => res.type('html').send(fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace(/__([A-Z]+)_JS__/g, (_, name) => `${name.toLowerCase()}.min.js`).replace('__BASE_CSS__', 'base.min.css').replace('<body ', '<body data-synthetic-preview="true" ').replace('<div id="app"', '<div style="padding:6px 16px;background:#fff3cd;color:#493800;text-align:center;font:13px sans-serif">Synthetic preview · generated fixtures only · no production connection</div><div id="app"')));
app.listen(port, '127.0.0.1', () => console.log(`Synthetic Errors preview: http://localhost:${port}/admin/errors and /admin/logs`));
