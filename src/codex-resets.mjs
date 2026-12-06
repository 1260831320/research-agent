import { createResetStore, eventKey } from './reset-store.mjs';
import { formatBeijingTime, resetTargets, retryAfterMs, runMonitorCycle, startMonitor } from './reset-monitor.mjs';
import { sendFeishuText } from './feishu.mjs';

export { resetTargets, retryAfterMs };

const API_URL = 'https://codex-resets.com/api/v1/resets?limit=100';

export const validateResetPage = (body) => {
  if (!Array.isArray(body.data) || typeof body.pagination?.has_more !== 'boolean') {
    throw new Error('Invalid Codex Resets response envelope');
  }
  const events = body.data.filter((event) => event.status !== 'scheduled');
  for (const event of events) {
    if (typeof event.id !== 'string' || !event.id || event.id.length > 64
      || !['regular', 'banked'].includes(event.reset_type) || !Number.isFinite(Date.parse(event.announced_at))
      || typeof event.text !== 'string' || typeof event.source?.type !== 'string' || !event.source.type
      || (event.status !== undefined && event.status !== 'executed')) {
      throw new Error('Invalid executed Codex reset event');
    }
    if (event.source.url && !/^https:\/\//.test(event.source.url)) throw new Error('Invalid Codex reset source URL');
  }
  if (body.pagination.has_more && (typeof body.pagination.next_cursor !== 'string'
    || !/^[A-Za-z0-9_-]{1,1024}$/.test(body.pagination.next_cursor))) {
    throw new Error('Invalid Codex Resets pagination cursor');
  }
  return { events, pagination: body.pagination };
};

export const buildResetMessage = (event) => {
  const banked = event.reset_type === 'banked';
  const author = event.source?.author
    ? `@${String(event.source.author).replace(/^@/, '')}`
    : '社区观察记录（未附 X 公告）';
  return [
    `🔔 Codex 配额重置提醒｜${banked ? 'Banked reset（储备重置额度）' : 'Full reset（全量重置）'}`,
    banked ? '社区记录显示已发放储备重置额度，可按需手动启用。' : '社区记录显示已执行 Codex 用量重置。',
    '',
    `• 公告时间：${formatBeijingTime(event.announced_at)}`,
    `• 重置类型：${banked ? 'Banked reset（发放储备重置次数）' : 'Full reset（直接重置当前周期额度）'}`,
    `• 发布来源：${author}`,
    '',
    '原推内容：',
    event.text.slice(0, 2000),
    '',
    `原推链接：${event.source?.url || '无（社区观察记录）'}`,
    '数据来源：Codex Resets https://codex-resets.com',
    '实际到账情况请以你的 Codex 账号为准。'
  ].join('\n');
};

export const fetchCodexResets = async ({ config, state, fetchImpl = fetch, now = Date.now(), signal }) => {
  let url = API_URL;
  let etag = '';
  const events = [];
  const visited = new Set();
  for (let page = 0; page < 10; page += 1) {
    if (visited.has(url)) throw new Error('Repeated Codex Resets pagination cursor');
    visited.add(url);
    const response = await fetchImpl(url, {
      headers: {
        Accept: 'application/json',
        ...(page === 0 && state.initialized_at && state.etag ? { 'If-None-Match': state.etag } : {})
      },
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(config.codexResetsTimeoutMs)])
        : AbortSignal.timeout(config.codexResetsTimeoutMs)
    });
    if (response.status === 304 && page === 0 && state.initialized_at) {
      etag = state.etag;
      break;
    }
    if (!response.ok) {
      const error = new Error(`Codex Resets API HTTP ${response.status}`);
      error.retryAfterMs = retryAfterMs(response.headers.get('retry-after'), now);
      throw error;
    }
    const text = await response.text();
    if (text.length > 2_000_000) throw new Error('Codex Resets page exceeds size limit');
    const parsed = validateResetPage(JSON.parse(text));
    if (page === 0) etag = response.headers.get('etag') || '';
    events.push(...parsed.events);
    // Read every page on a changed response: a scheduled reset may only
    // become executed later while keeping an older announcement timestamp.
    // Commit the ETag only after the complete snapshot has been ingested.
    if (!parsed.pagination.has_more) break;
    if (page === 9) throw new Error('Codex Resets history exceeded the 10-page safety limit');
    url = `${API_URL}&cursor=${encodeURIComponent(parsed.pagination.next_cursor)}`;
  }
  const unique = [...new Map(events.map((event) => [eventKey(event), event])).values()]
    .sort((a, b) => Date.parse(a.announced_at) - Date.parse(b.announced_at));
  return { events: unique, etag };
};

export const runResetCycle = async ({
  config,
  store,
  fetchImpl = fetch,
  send = sendFeishuText,
  nowMs = Date.now,
  random = Math.random,
  signal
}) => runMonitorCycle({
  config,
  store,
  pollMs: config.codexResetsPollMs,
  jitterMs: config.codexResetsJitterMs,
  fetchEvents: fetchCodexResets,
  buildMessage: buildResetMessage,
  fetchImpl,
  send,
  nowMs,
  random,
  signal
});

export const startResetMonitor = (config, { isBusy = () => false, log = console.log } = {}) => startMonitor({
  enabled: config.codexResetsEnabled,
  label: 'Codex reset monitor',
  config,
  createStore: () => createResetStore(config, { source: 'codex' }),
  pollMs: config.codexResetsPollMs,
  jitterMs: config.codexResetsJitterMs,
  fetchEvents: fetchCodexResets,
  buildMessage: buildResetMessage,
  isBusy,
  log
});
