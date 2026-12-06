import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import {
  buildAgyResetMessage,
  callMcpTool,
  fetchAgyResets,
  parseMcpResponse,
  runAgyResetCycle,
  validateAgyTimelineResult
} from '../src/agy-resets.mjs';
import { createResetStore, deliveryUuid } from '../src/reset-store.mjs';
import { resetTargets } from '../src/reset-monitor.mjs';

const agyEvent = (id, overrides = {}) => ({
  id,
  announced_at: '2026-12-05T22:05:13Z',
  author_handle: '@_mohansolo',
  models: ['Gemini'],
  audience: ['everyone'],
  reason_tags: ['product release'],
  gap_days_from_previous: 4.7,
  summary: '庆祝 Google Antigravity 周活跃用户突破 500 万，官方为全员重置 Gemini 配额。',
  quote: 'Antigravity is growing quickly, just hit 5 million weekly active users! Resetting Gemini quota for everyone!',
  source_url: `https://x.com/_mohansolo/status/${id}`,
  ...overrides
});

const mcpJsonResponse = (result, id = 1, headers = {}) => new Response(JSON.stringify({
  jsonrpc: '2.0',
  id,
  result
}), { headers: { 'Content-Type': 'application/json', ...headers } });

const timelineResult = (events, totalMatched = events.length) => ({
  content: [{ type: 'text', text: `Matched ${events.length}` }],
  structuredContent: {
    total_matched: totalMatched,
    returned_count: events.length,
    events
  },
  isError: false
});

const config = {
  databaseUrl: process.env.RESET_TEST_DATABASE_URL || 'postgresql://localhost/reset_monitor_test',
  feishuEnabled: true,
  feishuAppId: 'app-test',
  feishuAppSecret: 'test-only',
  feishuRecipientChatId: 'oc_group',
  feishuRecipientOpenId: 'ou_user',
  feishuResetRecipientOpenIds: ['ou_user', 'ou_colleague'],
  codexResetsPollMs: 900000,
  codexResetsJitterMs: 60000,
  codexResetsTimeoutMs: 1000,
  agyResetsMcpUrl: 'https://antigravityreset.online/mcp',
  agyResetsPollMs: 900000,
  agyResetsJitterMs: 60000,
  agyResetsTimeoutMs: 1000
};

test('AGY MCP message formatting includes Beijing time, scope, source link and distinct UUIDs', () => {
  const normalized = validateAgyTimelineResult(timelineResult([agyEvent('2026-12-05-reset')])).events[0];
  const everyoneMsg = buildAgyResetMessage(normalized);
  assert.match(everyoneMsg, /🚀 AGY 配额重置提醒｜Gemini（全员可用）/);
  assert.match(everyoneMsg, /2026-12-06 06:05:13 北京时间（UTC\+8）/);
  assert.match(everyoneMsg, /全员（含免费与付费）｜模型池：Gemini/);
  assert.match(everyoneMsg, /版本发布 \/ 里程碑｜距上次重置：4\.7 天/);
  assert.match(everyoneMsg, /https:\/\/antigravityreset\.online\/zh\//);

  const paid = validateAgyTimelineResult(timelineResult([agyEvent('2026-05-25-paid', {
    models: ['All models'],
    audience: ['paid plans'],
    reason_tags: ['model launch'],
    gap_days_from_previous: null
  })])).events[0];
  const paidMsg = buildAgyResetMessage(paid);
  assert.match(paidMsg, /全部模型（仅付费方案）/);
  assert.match(paidMsg, /仅付费方案（Pro \/ Ultra）｜模型池：全部模型/);
  assert.doesNotMatch(paidMsg, /距上次重置/);

  const target = resetTargets(config)[0];
  assert.notEqual(
    deliveryUuid({ id: 'same-id', reset_type: 'verified' }, target, 'agy'),
    deliveryUuid({ id: 'same-id', reset_type: 'verified' }, target, 'codex')
  );
  assert.equal(
    deliveryUuid({ id: '1', reset_type: 'regular' }, target),
    deliveryUuid({ id: '1', reset_type: 'regular' }, target, 'codex')
  );
});

test('AGY MCP parser handles JSON, SSE, tool errors, and session initialization fallback', async () => {
  const sseBody = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"events":[]},"isError":false}}\n\n';
  assert.deepEqual(parseMcpResponse(sseBody, 'text/event-stream', 1).structuredContent.events, []);
  assert.throws(() => parseMcpResponse(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ text: 'boom' }] } })), /boom/);
  assert.throws(() => parseMcpResponse(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'bad params' } })), /bad params/);

  const calls = [];
  const fetchWithSession = async (url, options) => {
    const rpc = JSON.parse(options.body);
    calls.push({ method: rpc.method, session: options.headers['Mcp-Session-Id'] || '' });
    if (rpc.method === 'tools/call' && !options.headers['Mcp-Session-Id']) {
      return new Response('Missing session', { status: 400 });
    }
    if (rpc.method === 'initialize') {
      return mcpJsonResponse({ protocolVersion: '2025-03-26', capabilities: {} }, rpc.id, { 'Mcp-Session-Id': 'sess_1' });
    }
    if (rpc.method === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    }
    return mcpJsonResponse(timelineResult([agyEvent('s1')]), rpc.id);
  };
  const result = await callMcpTool({ url: config.agyResetsMcpUrl, name: 'get_reset_timeline', args: { limit: 50, locale: 'zh' }, fetchImpl: fetchWithSession });
  assert.equal(result.structuredContent.events.length, 1);
  assert.deepEqual(calls.map((c) => `${c.method}:${c.session}`), [
    'tools/call:',
    'initialize:',
    'notifications/initialized:sess_1',
    'tools/call:sess_1'
  ]);
});

test('AGY timeline validation accepts omitted verification_status, filters unverified, and paginates baseline', async () => {
  const valid = validateAgyTimelineResult(timelineResult([
    agyEvent('verified-implicit'),
    agyEvent('verified-explicit', { verification_status: 'verified' }),
    agyEvent('unverified-item', { verification_status: 'unverified' }),
    agyEvent('scheduled-item', { verification_status: 'scheduled' })
  ]));
  assert.deepEqual(valid.events.map((e) => e.id), ['verified-implicit', 'verified-explicit']);
  assert.throws(() => validateAgyTimelineResult(timelineResult([agyEvent('bad id')])));
  assert.throws(() => validateAgyTimelineResult(timelineResult([agyEvent('bad-url', { source_url: 'http://x.com/1' })])));

  const requests = [];
  const fetched = await fetchAgyResets({
    config,
    state: { initialized_at: null },
    fetchImpl: async (url, options) => {
      const rpc = JSON.parse(options.body);
      requests.push(rpc.params.arguments);
      if (!rpc.params.arguments.to) {
        return mcpJsonResponse(timelineResult([
          agyEvent('e3', { announced_at: '2026-12-05T22:05:13Z' }),
          agyEvent('e2', { announced_at: '2026-11-20T10:00:00Z' })
        ], 3), rpc.id);
      }
      return mcpJsonResponse(timelineResult([
        agyEvent('e1', { announced_at: '2026-05-21T05:25:12Z' })
      ], 3), rpc.id);
    }
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].to, '2026-11-20');
  assert.deepEqual(fetched.events.map((e) => e.id), ['e1', 'e2', 'e3']);
});

test('PostgreSQL AGY monitor integration: baseline, 3-target fanout, retries, backoff, and independent lock from Codex',
  { skip: !process.env.RESET_TEST_DATABASE_URL }, async (t) => {
    const url = new URL(config.databaseUrl);
    assert.equal(url.pathname, '/reset_monitor_test', 'integration test only uses the dedicated test database');
    const db = new pg.Pool({ connectionString: config.databaseUrl });
    const agyStore = createResetStore(config, { source: 'agy' });
    const codexStore = createResetStore(config, { source: 'codex' });
    t.after(async () => { await agyStore.close(); await codexStore.close(); await db.end(); });
    await db.query('SELECT pg_advisory_lock(724311, 99)');
    try {
      await db.query(await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'));
    } finally {
      await db.query('SELECT pg_advisory_unlock(724311, 99)');
    }
    const clear = async () => db.query(
      'TRUNCATE research_agy_deliveries, research_agy_events, research_agy_monitor'
    );
    const dueAgy = async () => db.query("UPDATE research_agy_monitor SET next_poll_at = NOW() - interval '1 second'");
    const sent = [];
    const send = async (text, cfg, target, signal, uuid) => { sent.push({ text, target, uuid }); return `om_${sent.length}`; };
    const cycle = (fetchImpl, sender = send) => runAgyResetCycle({
      config, store: agyStore, fetchImpl, send: sender, random: () => 0
    });

    await t.test('baseline records history without sending notifications', async () => {
      await clear();
      await cycle(async (u, opts) => mcpJsonResponse(timelineResult([agyEvent('old-1')]), JSON.parse(opts.body).id));
      assert.equal(sent.length, 0);
      assert.equal((await agyStore.summary()).events.baseline, 1);
    });

    await t.test('new verified event fans out to group + 2 private recipients; restart does not resend', async () => {
      await dueAgy();
      await cycle(async (u, opts) => mcpJsonResponse(timelineResult([agyEvent('new-1'), agyEvent('old-1')]), JSON.parse(opts.body).id));
      assert.equal(sent.length, 3);
      assert.deepEqual(sent.map((s) => `${s.target.type}:${s.target.id}`).sort(), [
        'chat_id:oc_group',
        'open_id:ou_colleague',
        'open_id:ou_user'
      ]);
      assert.equal(new Set(sent.map((s) => s.uuid)).size, 3);

      const restarted = createResetStore(config, { source: 'agy' });
      try {
        await dueAgy();
        await runAgyResetCycle({
          config,
          store: restarted,
          fetchImpl: async (u, opts) => mcpJsonResponse(timelineResult([agyEvent('new-1')]), JSON.parse(opts.body).id),
          send,
          random: () => 0
        });
        assert.equal(sent.length, 3);
      } finally {
        await restarted.close();
      }
    });

    await t.test('only failed private route retries during 429 source backoff', async () => {
      await dueAgy();
      await cycle(
        async (u, opts) => mcpJsonResponse(timelineResult([agyEvent('retry-1')]), JSON.parse(opts.body).id),
        async (...args) => {
          if (args[2].type === 'open_id' && args[2].id === 'ou_colleague') throw new Error('known rejection');
          return send(...args);
        }
      );
      const before = sent.length;
      await db.query("UPDATE research_agy_deliveries SET next_attempt_at = NOW() - interval '1 second' WHERE status = 'pending'");
      await dueAgy();
      await cycle(async () => new Response(null, { status: 429, headers: { 'retry-after': '7200' } }));
      const state = (await agyStore.summary()).monitor;
      assert.ok(state.next_poll_at.getTime() - Date.now() > 7100000);
      assert.equal(sent.length, before + 1);
      assert.equal(sent.at(-1).target.id, 'ou_colleague');
      assert.equal((await agyStore.summary()).deliveries.pending, undefined);
    });

    await t.test('AGY and Codex advisory locks do not block each other', async () => {
      await clear();
      let releaseAgy;
      const blocked = new Promise((resolve) => { releaseAgy = resolve; });
      let agyEntered;
      const entering = new Promise((resolve) => { agyEntered = resolve; });
      const firstAgy = cycle(async (u, opts) => {
        agyEntered();
        await blocked;
        return mcpJsonResponse(timelineResult([agyEvent('concurrent-agy')]), JSON.parse(opts.body).id);
      });
      await entering;
      const competingAgy = createResetStore(config, { source: 'agy' });
      try {
        const busyResult = await runAgyResetCycle({
          config, store: competingAgy, fetchImpl: async () => { throw new Error('double poll'); }, send
        });
        assert.equal(busyResult.status, 'busy');
        let codexEntered = false;
        for (let i = 0; i < 20 && !codexEntered; i += 1) {
          const lockCheck = await codexStore.withLock(async () => ({ status: 'acquired' }));
          if (lockCheck.status === 'acquired') codexEntered = true;
          else await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.equal(codexEntered, true);
      } finally {
        releaseAgy();
        await firstAgy;
        await competingAgy.close();
      }
    });

    await t.test('uncertain delivery expires after 50 minutes without resending', async () => {
      await clear();
      await cycle(async (u, opts) => mcpJsonResponse(timelineResult([agyEvent('base')]), JSON.parse(opts.body).id));
      await dueAgy();
      await cycle(
        async (u, opts) => mcpJsonResponse(timelineResult([agyEvent('ambiguous-agy')]), JSON.parse(opts.body).id),
        async () => { const err = new Error('timeout'); err.deliveryUncertain = true; throw err; }
      );
      await db.query("UPDATE research_agy_deliveries SET first_attempt_at = NOW() - interval '55 minutes', next_attempt_at = NOW() - interval '1 second' WHERE event_id = 'ambiguous-agy'");
      const before = sent.length;
      await cycle(async () => { throw new Error('unexpected poll'); });
      assert.equal(sent.length, before);
      assert.equal((await agyStore.summary()).deliveries.uncertain, 3);
    });
  });
