const { expect } = require('chai');
const { Response, fetch, setTimeout } = globalThis;
require('ts-node/register/transpile-only');
const logs = require('../src/server/admin-logs');

const NOW = Date.parse('2026-12-01T12:00:00Z');
const iso = minutes => new Date(NOW - minutes * 60000).toISOString();

describe('admin logs (LogsQL search)', function () {
  this.timeout(10000);
  let savedUrl, originalFetch, calls;
  beforeEach(() => {
    savedUrl = process.env.ADMIN_LOG_URL; originalFetch = global.fetch; calls = [];
    process.env.ADMIN_LOG_URL = 'http://logging.test:9428';
  });
  afterEach(() => { global.fetch = originalFetch; if (savedUrl === undefined) delete process.env.ADMIN_LOG_URL; else process.env.ADMIN_LOG_URL = savedUrl; });
  const respond = body => async (url, options) => { calls.push([url, options]); return typeof body === 'function' ? body(url, options) : new Response(body); };

  describe('validation', () => {
    it('accepts a bounded request and fills defaults', () => {
      const request = logs.logsRequest({ q: 'service:api', start: iso(60), end: iso(0), limit: '50' }, 'query', NOW);
      expect(request).to.include({ q: 'service:api', start: iso(60), end: iso(0), limit: 50 });
      const defaults = logs.logsRequest({}, 'query', NOW);
      expect(defaults).to.include({ q: '', end: iso(0), start: iso(60), limit: 200 });
      expect(logs.logsRequest({ start: iso(1440), end: iso(0) }, 'hits', NOW)).to.include({ step: 1800, stepLabel: '30m' });
      expect(logs.logsRequest({ start: iso(60), end: iso(0), step: '1m' }, 'hits', NOW)).to.include({ step: 60, stepLabel: '1m' });
      expect(logs.logsRequest({ fields: 'module,viewer' }, 'facets', NOW).fields).to.include.members(['service', 'module', 'viewer']);
      expect(logs.logsRequest({ start: '2026-12-01T11:00:00.123456789Z', end: iso(0) }, 'query', NOW).start).to.equal('2026-12-01T11:00:00.123456789Z');
    });

    it('rejects anything else', () => {
      const bad = [
        [{ q: ['a'] }, 'query'], [{ url: 'http://x' }, 'query'], [{ q: 'a\nb' }, 'query'], [{ q: 'a\rb' }, 'query'], [{ q: 'x'.repeat(2001) }, 'query'],
        [{ start: 'yesterday' }, 'query'], [{ start: iso(60), end: '2026-12-01' }, 'query'], [{ start: iso(0), end: iso(60) }, 'query'],
        [{ start: iso(32 * 1440), end: iso(0) }, 'query'], [{ limit: '0' }, 'query'], [{ limit: '1001' }, 'query'], [{ limit: '20abc' }, 'query'],
        [{ step: '5s' }, 'hits'], [{ step: '2d' }, 'hits'], [{ step: '1w' }, 'hits'], [{ start: iso(31 * 1440), end: iso(0), step: '10s' }, 'hits'],
        [{ fields: 'requestId' }, 'facets'], [{ limit: '10' }, 'facets'], [{ step: '1m' }, 'query'],
      ];
      for (const [query, kind] of bad) expect(() => logs.logsRequest(query, kind, NOW), JSON.stringify(query)).to.throw(logs.InvalidLogsRequest);
      expect(() => logs.logsRequest({ start: iso(31 * 1440), end: iso(0) }, 'query', NOW)).not.to.throw();
    });

    it('checks that parentheses balance outside quotes', () => {
      expect(logs.balanced('service:api (status:500 OR status:502)')).to.equal(true);
      expect(logs.balanced('route:="/a(b"')).to.equal(true);
      expect(logs.balanced('*) OR (*')).to.equal(false);
      expect(logs.balanced('(a')).to.equal(false);
      expect(logs.balanced('a:"unterminated')).to.equal(false);
    });
  });

  describe('queries', () => {
    it('wraps the query in the time range, sorts newest first, limits, and strips stream internals', async () => {
      const long = 'y'.repeat(5000);
      global.fetch = respond([{ _time: iso(1), _msg: 'edge_request', _stream: '{service="nginx"}', _stream_id: 'abc', service: 'nginx', status: '502', note: long }, 'not json', { _time: iso(2), service: 'api' }].map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n') + '\n');
      const result = await logs.queryLogs(logs.logsRequest({ q: 'service:nginx status:>=500', start: iso(60), end: iso(0), limit: '50' }, 'query', NOW));
      const [url, options] = calls[0];
      expect(url).to.equal('http://logging.test:9428/select/logsql/query');
      expect(options.redirect).to.equal('error');
      expect(options.body.get('query')).to.equal(`_time:[${iso(60)}, ${iso(0)}) (service:nginx status:>=500) | sort by (_time desc) | limit 50`);
      expect(options.body.get('limit')).to.equal('50');
      expect(options.body.get('start')).to.equal(iso(60));
      expect(options.body.get('end')).to.equal(iso(0));
      expect(result.state).to.equal('ready');
      expect(result.rows).to.have.length(2);
      expect(result.rows[0]).to.not.have.any.keys('_stream', '_stream_id');
      expect(result.rows[0]).to.include({ _msg: 'edge_request', status: '502' });
      expect(result.rows[0].note).to.have.length(4097);
      await logs.queryLogs(logs.logsRequest({ start: iso(60), end: iso(0) }, 'query', NOW));
      expect(calls[1][1].body.get('query')).to.equal(`_time:[${iso(60)}, ${iso(0)}) (*) | sort by (_time desc) | limit 200`);
    });

    it('refuses unbalanced parentheses without calling the backend', async () => {
      global.fetch = respond('');
      const result = await logs.queryLogs(logs.logsRequest({ q: '*) OR (*' }, 'query', NOW));
      expect(result).to.include({ state: 'invalid_query' });
      expect(calls).to.have.length(0);
    });

    it('maps a VictoriaLogs 400 to invalid_query with its message', async () => {
      global.fetch = respond(() => new Response('cannot parse query: ' + 'z'.repeat(1000), { status: 400 }));
      const result = await logs.queryLogs(logs.logsRequest({ q: 'foo:bar baz:(' + ')' }, 'query', NOW));
      expect(result.state).to.equal('invalid_query');
      expect(result.error).to.match(/^cannot parse query/).and.have.length(300);
    });

    it('is unavailable without ADMIN_LOG_URL, with an invalid one, on 5xx and on network failures', async () => {
      global.fetch = respond('');
      delete process.env.ADMIN_LOG_URL;
      expect(await logs.queryLogs(logs.logsRequest({}, 'query', NOW))).to.include({ state: 'unavailable', reason: 'disabled' });
      process.env.ADMIN_LOG_URL = 'http://user:pass@logging.test/';
      expect(await logs.queryLogs(logs.logsRequest({}, 'query', NOW))).to.include({ state: 'unavailable', reason: 'misconfigured' });
      expect(calls).to.have.length(0);
      process.env.ADMIN_LOG_URL = 'http://logging.test';
      global.fetch = respond(() => new Response('', { status: 503 }));
      expect((await logs.queryLogs(logs.logsRequest({}, 'query', NOW))).state).to.equal('unavailable');
      global.fetch = async () => { throw new Error('ECONNREFUSED'); };
      expect(await logs.queryLogs(logs.logsRequest({}, 'query', NOW))).to.include({ state: 'unavailable', reason: 'unreachable' });
    });

    it('answers busy beyond the concurrency limit', async () => {
      const pending = [];
      global.fetch = (url, options) => new Promise(resolve => { calls.push([url, options]); pending.push(() => resolve(new Response(''))); });
      const request = logs.logsRequest({}, 'query', NOW);
      const running = Array.from({ length: logs.LOGS_CONCURRENCY }, () => logs.queryLogs(request));
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(await logs.queryLogs(request)).to.include({ state: 'busy' });
      pending.forEach(resolve => resolve());
      expect((await Promise.all(running)).map(result => result.state)).to.deep.equal(Array(logs.LOGS_CONCURRENCY).fill('ready'));
      global.fetch = respond('');
      expect((await logs.queryLogs(request)).state).to.equal('ready');
    });

    it('caps the answer at 4 MiB and keeps only complete records', async () => {
      const line = JSON.stringify({ _time: iso(1), service: 'api', pad: 'p'.repeat(1000) }) + '\n';
      global.fetch = respond(line.repeat(Math.ceil(logs.LOGS_BYTE_CAP / line.length) + 10));
      const result = await logs.queryLogs(logs.logsRequest({ limit: '1000' }, 'query', NOW));
      expect(result).to.include({ state: 'ready', truncated: true });
      expect(result.rows.length).to.be.at.most(1000);
      expect(result.rows.every(row => row.pad.length === 1000)).to.equal(true);
    });

    it('reads severity hits per step', async () => {
      global.fetch = respond(JSON.stringify({ hits: [
        { fields: { severity: 'error' }, timestamps: [iso(60), iso(30), 'bad'], values: [2, 3, 4], total: 5 },
        { fields: { severity: 'info' }, timestamps: [iso(60)], values: [40], total: 40 },
      ] }));
      const result = await logs.logHits(logs.logsRequest({ q: 'service:api', start: iso(60), end: iso(0) }, 'hits', NOW));
      expect(calls[0][0]).to.equal('http://logging.test:9428/select/logsql/hits');
      expect(calls[0][1].body.get('field')).to.equal('severity');
      expect(calls[0][1].body.get('step')).to.equal('1m');
      expect(calls[0][1].body.get('query')).to.equal(`_time:[${iso(60)}, ${iso(0)}) (service:api)`);
      expect(result).to.include({ state: 'ready', stepSeconds: 60 });
      expect(result.series[0]).to.deep.equal({ severity: 'error', total: 5, points: [[iso(60), 2], [iso(30), 3]] });
    });

    it('keeps facets of the allowlisted fields only, 8 values each, reading only those fields', async () => {
      const lines = (name, n) => Array.from({ length: n }, (_, i) => JSON.stringify({ field_name: name, field_value: `v${i}`, hits: String(10 - i) }));
      global.fetch = respond([...lines('requestId', 3), ...lines('service', 12), ...lines('_stream', 1), ...lines('module', 2)].join('\n') + '\n');
      const result = await logs.logFacets(logs.logsRequest({ q: 'service:api', start: iso(60), end: iso(0) }, 'facets', NOW));
      expect(calls[0][0]).to.match(/\/select\/logsql\/query$/);
      const query = calls[0][1].body.get('query');
      expect(query.startsWith(`_time:[${iso(60)}, ${iso(0)}) (service:api) | fields service, severity,`)).to.equal(true);
      expect(query.endsWith(' | facets 8 keep_const_fields')).to.equal(true);
      expect(query).not.to.include('requestId');
      expect(result.facets.map(f => f.field)).to.deep.equal(['service']);
      expect(result.facets[0].values).to.have.length(8);
      expect(result.facets[0].values[0]).to.deep.equal({ value: 'v0', hits: 10 });
      const asked = await logs.logFacets(logs.logsRequest({ fields: 'module' }, 'facets', NOW));
      expect(calls[1][1].body.get('query')).to.include(', module | facets 8');
      expect(asked.facets.map(f => f.field)).to.deep.equal(['service', 'module']);
    });
  });

  describe('routes', () => {
    let server, base, utils, previous, AdminIssueStateModel;
    before(async () => {
      const express = require('express');
      utils = require('../src/server/routes/route-utils');
      AdminIssueStateModel = require('../src/core/model/adminIssueStates/adminIssueStates.model').default;
      previous = utils.getUser;
      utils.getUser = async req => ({ id: 'fixture', model: { id: 'fixture' }, isAdmin: req.headers['x-admin'] === 'yes' });
      const app = express(); app.use(express.json());
      app.use((req, res, next) => { req.isAuthenticated = () => req.headers['x-login'] === 'yes'; next(); });
      app.use('/api/admin', require('../src/server/routes/admin').default);
      server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
      base = `http://127.0.0.1:${server.address().port}/api/admin`;
    });
    after(async () => { utils.getUser = previous; await new Promise(resolve => server.close(resolve)); });
    const admin = { 'x-login': 'yes', 'x-admin': 'yes' };

    it('serves logs only to admins, validates, never caches, and reports unavailable central logs', async () => {
      delete process.env.ADMIN_LOG_URL;
      global.fetch = async () => { throw new Error('no backend call expected'); };
      for (const kind of ['query', 'hits', 'facets']) {
        expect((await fetch(`${base}/logs/${kind}`)).status).to.equal(401);
        expect((await fetch(`${base}/logs/${kind}`, { headers: { 'x-login': 'yes' } })).status).to.equal(401);
        const ok = await fetch(`${base}/logs/${kind}`, { headers: admin });
        expect(ok.status).to.equal(200);
        expect(ok.headers.get('cache-control')).to.equal('no-store');
        expect(await ok.json()).to.include({ state: 'unavailable', reason: 'disabled' });
        const bad = await fetch(`${base}/logs/${kind}?start=yesterday`, { headers: admin });
        expect(bad.status).to.equal(400);
        expect(bad.headers.get('cache-control')).to.equal('no-store');
        expect(await bad.json()).to.deep.equal({ error: 'invalid_request' });
      }
      expect((await fetch(`${base}/logs/query?limit=5000`, { headers: admin })).status).to.equal(400);
      expect((await fetch(`${base}/logs/query?q=a%0Ab`, { headers: admin })).status).to.equal(400);
    });

    it('passes the query through to VictoriaLogs for admins', async () => {
      global.fetch = respond(JSON.stringify({ _time: iso(1), service: 'api' }) + '\n');
      const response = await fetch(`${base}/logs/query?q=${encodeURIComponent('service:api')}&start=${iso(60)}&end=${iso(0)}&limit=10`, { headers: admin });
      const body = await response.json();
      expect(body).to.include({ state: 'ready', truncated: false });
      expect(body.rows).to.deep.equal([{ _time: iso(1), service: 'api' }]);
      expect(calls[0][1].body.get('query')).to.equal(`_time:[${iso(60)}, ${iso(0)}) (service:api) | sort by (_time desc) | limit 10`);
    });

    it('guards issue state changes: admin only, validated, 503 without the database', async () => {
      const fp = 'ab'.repeat(8);
      const put = (id, body, headers = admin) => fetch(`${base}/errors/issues/${id}/state`, { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect((await put(fp, { status: 'resolved' }, {})).status).to.equal(401);
      expect((await put(fp, { status: 'resolved' }, { 'x-login': 'yes' })).status).to.equal(401);
      expect((await put('not-hex', { status: 'resolved' })).status).to.equal(400);
      expect((await put(fp, { status: 'archived' })).status).to.equal(400);
      expect(AdminIssueStateModel.db.readyState).to.not.equal(1);
      const down = await put(fp, { status: 'resolved' });
      expect(down.status).to.equal(503);
      const bulk = await fetch(`${base}/errors/issues/state`, { method: 'POST', headers: { ...admin, 'content-type': 'application/json' }, body: JSON.stringify({ status: 'ignored', fingerprints: Array(101).fill(fp) }) });
      expect(bulk.status).to.equal(400);
    });
  });
});
