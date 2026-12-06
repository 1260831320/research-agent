import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFeishuDigest, clearFeishuTokenCache, resolveFeishuTarget,
  sendFeishuAlert, sendFeishuDigest, sendFeishuText
} from '../src/feishu.mjs';
import { loadConfig } from '../src/config.mjs';
import { resetTargets } from '../src/codex-resets.mjs';

test('builds a compact private Feishu digest', () => {
  const text = buildFeishuDigest({
    date: '2026-08-17',
    model: 'qwen3.8-max',
    trends: [{ tag: 'RAG', appearances: 2 }],
    papers: [{
      title: 'Reliable RAG', totalScore: 9.1, tags: ['RAG'], oneSentence: '摘要。',
      whyImportant: '重要。', url: 'https://arxiv.org/abs/1', githubUrl: ''
    }]
  });
  assert.match(text, /AI 论文日报/);
  assert.match(text, /Reliable RAG/);
  assert.match(text, /qwen3\.8-max/);
});

test('prefers a Feishu group chat over the private recipient', () => {
  assert.deepEqual(resolveFeishuTarget({
    feishuRecipientChatId: 'oc_group',
    feishuRecipientOpenId: 'ou_person'
  }), { id: 'oc_group', type: 'chat_id', channel: 'feishu-group' });
});

const config = {
  feishuEnabled: true, alertOnEmpty: true,
  feishuAppId: 'test-app', feishuAppSecret: 'test-secret',
  feishuRecipientChatId: 'oc_group', feishuRecipientOpenId: 'ou_owner'
};

test('empty-digest errors go privately while a normal digest still goes to the group', async (t) => {
  const sends = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).includes('/auth/')) {
      return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 'test-token' }) };
    }
    sends.push({ url: String(url), body: JSON.parse(options.body) });
    return { ok: true, status: 200, json: async () => ({ code: 0, data: { message_id: `om_test_${sends.length}` } }) };
  });
  const alert = await sendFeishuAlert('Research failed: recency', config, AbortSignal.timeout(1_000));
  assert.equal(alert.status, 'sent');
  assert.equal(alert.targetType, 'open_id');
  assert.match(sends[0].url, /receive_id_type=open_id$/);
  assert.equal(sends[0].body.receive_id, 'ou_owner');

  const digest = await sendFeishuDigest({ date: '2026-10-14', model: 'test-model', papers: [{
    title: 'Test paper', totalScore: 9, tags: [], oneSentence: 'Summary', whyImportant: 'Value', url: 'https://example.test/paper'
  }] }, config, AbortSignal.timeout(1_000));
  assert.equal(digest.status, 'delivered');
  assert.match(sends[1].url, /receive_id_type=chat_id$/);
  assert.equal(sends[1].body.receive_id, 'oc_group');
});

test('missing private recipient does not send an error to the configured group', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request'); });
  const alert = await sendFeishuAlert('Research failed', { ...config, feishuRecipientOpenId: '' }, AbortSignal.timeout(1_000));
  assert.equal(alert.status, 'misconfigured');
  assert.equal(alert.targetType, 'open_id');
  assert.equal(fetch.mock.callCount(), 0);
});

test('failed private error delivery does not fall back to the configured group', async (t) => {
  const sends = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).includes('/auth/')) {
      return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 'test-token' }) };
    }
    sends.push({ url: String(url), body: JSON.parse(options.body) });
    return { ok: false, status: 400, json: async () => ({ code: 123, msg: 'Private delivery rejected' }) };
  });
  const alert = await sendFeishuAlert('Research failed', config, AbortSignal.timeout(1_000));
  assert.equal(alert.status, 'failed');
  assert.equal(sends.length, 1);
  assert.match(sends[0].url, /receive_id_type=open_id$/);
  assert.equal(sends[0].body.receive_id, 'ou_owner');
});

test('muted error alerts make no network requests', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request'); });
  for (const overrides of [{ alertOnEmpty: false }, { feishuEnabled: false }]) {
    const alert = await sendFeishuAlert('Research failed', { ...config, ...overrides }, AbortSignal.timeout(1_000));
    assert.equal(alert.status, 'disabled');
  }
  assert.equal(fetch.mock.callCount(), 0);
});

const report = { date: '2026-11-01', model: 'test-model', papers: [{
  title: 'Test paper', totalScore: 9, tags: [], oneSentence: 'Summary',
  whyImportant: 'Value', url: 'https://example.test/paper'
}] };

test('loads the private-only digest switch without changing reset targets', () => {
  const previous = process.env.FEISHU_RESEARCH_DIGEST_PRIVATE_ONLY;
  try {
    delete process.env.FEISHU_RESEARCH_DIGEST_PRIVATE_ONLY;
    assert.equal(loadConfig().feishuDigestPrivateOnly, false);
    process.env.FEISHU_RESEARCH_DIGEST_PRIVATE_ONLY = '1';
    assert.equal(loadConfig().feishuDigestPrivateOnly, true);
    const privateConfig = { ...config, databaseUrl: 'postgresql://unused/test', feishuDigestPrivateOnly: true };
    assert.deepEqual(resolveFeishuTarget(privateConfig), {
      id: 'ou_owner', type: 'open_id', channel: 'feishu-private'
    });
    assert.deepEqual(resetTargets(privateConfig), [
      { type: 'chat_id', id: 'oc_group' }, { type: 'open_id', id: 'ou_owner' }
    ]);
  } finally {
    if (previous === undefined) delete process.env.FEISHU_RESEARCH_DIGEST_PRIVATE_ONLY;
    else process.env.FEISHU_RESEARCH_DIGEST_PRIVATE_ONLY = previous;
  }
});

test('private-only digest sends to the owner even when a group is configured', async (t) => {
  const sends = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).includes('/auth/')) {
      return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 'test-token' }) };
    }
    sends.push({ url: String(url), body: JSON.parse(options.body) });
    return { ok: true, status: 200, json: async () => ({ code: 0, data: { message_id: 'om_private' } }) };
  });
  const result = await sendFeishuDigest(report, { ...config, feishuDigestPrivateOnly: true });
  assert.equal(result.status, 'delivered');
  assert.equal(result.targetType, 'open_id');
  assert.equal(sends.length, 1);
  assert.match(sends[0].url, /receive_id_type=open_id$/);
  assert.equal(sends[0].body.receive_id, 'ou_owner');
});

test('private-only digest with no owner fails before network access despite a configured group', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request'); });
  const result = await sendFeishuDigest(report, {
    ...config, feishuDigestPrivateOnly: true, feishuRecipientOpenId: ''
  });
  assert.equal(result.status, 'misconfigured');
  assert.equal(result.targetType, 'open_id');
  assert.equal(result.attempts, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test('private-only digest retries only the owner when private delivery is rejected', async (t) => {
  const sends = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).includes('/auth/')) {
      return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 'test-token' }) };
    }
    sends.push({ url: String(url), body: JSON.parse(options.body) });
    return { ok: false, status: 400, json: async () => ({ code: 123, msg: 'Private delivery rejected' }) };
  });
  const result = await sendFeishuDigest(report, { ...config, feishuDigestPrivateOnly: true });
  assert.equal(result.status, 'failed');
  assert.equal(result.attempts, 3);
  assert.equal(sends.length, 3);
  for (const send of sends) {
    assert.match(send.url, /receive_id_type=open_id$/);
    assert.equal(send.body.receive_id, 'ou_owner');
  }
});

test('reset recipients support multiple open_ids without leaking paper digests or error alerts to extra recipients', async (t) => {
  const keys = ['FEISHU_RESEARCH_RECIPIENT_OPEN_ID', 'FEISHU_RESET_RECIPIENT_OPEN_IDS', 'FEISHU_RESEARCH_DIGEST_PRIVATE_ONLY', 'CODEX_RESETS_POLL_SECONDS', 'AGY_RESETS_POLL_SECONDS'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    delete process.env.CODEX_RESETS_POLL_SECONDS;
    delete process.env.AGY_RESETS_POLL_SECONDS;
    process.env.FEISHU_RESEARCH_RECIPIENT_OPEN_ID = 'ou_owner';
    process.env.FEISHU_RESET_RECIPIENT_OPEN_IDS = 'ou_owner, ou_colleague, ou_owner';
    process.env.FEISHU_RESEARCH_DIGEST_PRIVATE_ONLY = '1';
    const loaded = loadConfig();
    assert.equal(loaded.codexResetsPollMs, 900_000);
    assert.equal(loaded.agyResetsPollMs, 900_000);
    assert.deepEqual(loaded.feishuResetRecipientOpenIds, ['ou_owner', 'ou_colleague']);
    const merged = {
      ...loaded,
      ...config,
      feishuRecipientOpenId: loaded.feishuRecipientOpenId,
      feishuResetRecipientOpenIds: loaded.feishuResetRecipientOpenIds,
      feishuDigestPrivateOnly: loaded.feishuDigestPrivateOnly,
      databaseUrl: 'postgresql://unused/test'
    };
    assert.deepEqual(resetTargets(merged), [
      { type: 'chat_id', id: 'oc_group' },
      { type: 'open_id', id: 'ou_owner' },
      { type: 'open_id', id: 'ou_colleague' }
    ]);
    assert.deepEqual(resolveFeishuTarget(merged), {
      id: 'ou_owner', type: 'open_id', channel: 'feishu-private'
    });

    const sends = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      if (String(url).includes('/auth/')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 'test-token' }) };
      }
      sends.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { message_id: `om_${sends.length}` } }) };
    });
    await sendFeishuDigest(report, merged);
    await sendFeishuAlert('Empty digest', merged);
    assert.deepEqual(sends.map((s) => s.receive_id), ['ou_owner', 'ou_owner']);

    process.env.FEISHU_RESET_RECIPIENT_OPEN_IDS = 'ou_owner,bad_id';
    assert.throws(() => resetTargets({ ...merged, feishuResetRecipientOpenIds: loadConfig().feishuResetRecipientOpenIds }));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('Feishu token cache reuses unexpired tokens and evicts on invalid-token response', async (t) => {
  clearFeishuTokenCache();
  t.after(() => clearFeishuTokenCache());
  let authCalls = 0;
  let sendCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).includes('/auth/')) {
      authCalls += 1;
      return new Response(JSON.stringify({ code: 0, tenant_access_token: `tok_${authCalls}`, expire: 7200 }));
    }
    sendCalls += 1;
    if (sendCalls === 3) {
      return new Response(JSON.stringify({ code: 99991663, msg: 'invalid token' }), { status: 400 });
    }
    return new Response(JSON.stringify({ code: 0, data: { message_id: `om_${sendCalls}` } }));
  });
  const cfg = { ...config, feishuAppId: 'cache-app', feishuAppSecret: 'cache-secret' };
  const target = { type: 'open_id', id: 'ou_owner' };
  await sendFeishuText('msg1', cfg, target);
  await sendFeishuText('msg2', cfg, target);
  assert.equal(authCalls, 1);
  await assert.rejects(() => sendFeishuText('msg3', cfg, target), /99991663/);
  await sendFeishuText('msg4', cfg, target);
  assert.equal(authCalls, 2);
});
