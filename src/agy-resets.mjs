import { createResetStore, eventKey } from './reset-store.mjs';
import { formatBeijingTime, retryAfterMs, runMonitorCycle, startMonitor } from './reset-monitor.mjs';
import { sendFeishuText } from './feishu.mjs';

const DEFAULT_MCP_URL = 'https://antigravityreset.online/mcp';
const MCP_PROTOCOL_VERSION = '2025-03-26';

const AUDIENCE_LABELS = {
  everyone: '全员（含免费与付费）',
  'paid plans': '仅付费方案（Pro / Ultra）'
};

const MODEL_LABELS = {
  'All models': '全部模型'
};

const REASON_LABELS = {
  'product release': '版本发布 / 里程碑',
  'model launch': '新模型上线',
  'model sunset': '模型精简下线',
  holiday: '节日福利',
  incident: '故障修复 / 性能优化',
  load: '高峰负载扩容',
  backlash: '社区反馈响应',
  maintenance: '维护更新'
};

export const parseMcpResponse = (text, contentType = '', expectedId) => {
  if (typeof text !== 'string' || text.length > 2_000_000) {
    throw new Error('AGY MCP response exceeds size limit');
  }
  let rpc;
  if (String(contentType).toLowerCase().includes('text/event-stream')) {
    const blocks = text.split(/\r?\n\r?\n/);
    const messages = [];
    for (const block of blocks) {
      const dataLines = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart());
      if (dataLines.length === 0) continue;
      const payload = dataLines.join('\n').trim();
      if (!payload || payload === '[DONE]') continue;
      messages.push(JSON.parse(payload));
    }
    if (messages.length === 0) {
      throw new Error('AGY MCP SSE response contained no JSON-RPC payload');
    }
    rpc = (expectedId !== undefined ? messages.find((m) => m.id === expectedId) : undefined)
      || messages.findLast((m) => 'result' in m || 'error' in m)
      || messages.at(-1);
  } else {
    rpc = JSON.parse(text);
  }
  if (!rpc || typeof rpc !== 'object') {
    throw new Error('Invalid AGY MCP JSON-RPC envelope');
  }
  if (rpc.error) {
    throw new Error(`AGY MCP error ${rpc.error.code ?? 'unknown'}: ${rpc.error.message || 'Unknown error'}`);
  }
  if (rpc.result?.isError === true) {
    const textPart = Array.isArray(rpc.result.content)
      ? rpc.result.content.find((part) => typeof part?.text === 'string')?.text
      : '';
    throw new Error(`AGY MCP tool error: ${textPart || 'Tool reported failure'}`);
  }
  return rpc.result;
};

export const callMcpTool = async ({
  url = DEFAULT_MCP_URL,
  name,
  args = {},
  fetchImpl = fetch,
  signal,
  sessionId,
  timeoutMs = 15000,
  nowMs = Date.now
}) => {
  const postRpc = async (method, params, id, activeSessionId) => {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
      ...(activeSessionId ? { 'Mcp-Session-Id': activeSessionId } : {})
    };
    const body = JSON.stringify({
      jsonrpc: '2.0',
      ...(id !== undefined ? { id } : {}),
      method,
      params
    });
    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body,
      signal: requestSignal
    });
    return response;
  };

  let response = await postRpc('tools/call', { name, arguments: args }, 1, sessionId);
  if ((response.status === 400 || response.status === 404) && !sessionId) {
    const initResponse = await postRpc('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'ai-research-agent', version: '0.5.0' }
    }, 0);
    if (!initResponse.ok) {
      const error = new Error(`AGY MCP initialize HTTP ${initResponse.status}`);
      error.retryAfterMs = retryAfterMs(initResponse.headers?.get?.('retry-after'), nowMs());
      throw error;
    }
    const nextSessionId = initResponse.headers?.get?.('mcp-session-id') || '';
    const initText = await initResponse.text();
    parseMcpResponse(initText, initResponse.headers?.get?.('content-type') || '', 0);
    if (nextSessionId) {
      await postRpc('notifications/initialized', {}, undefined, nextSessionId).catch(() => {});
    }
    response = await postRpc('tools/call', { name, arguments: args }, 2, nextSessionId || undefined);
    if (!response.ok) {
      const error = new Error(`AGY MCP HTTP ${response.status}`);
      error.retryAfterMs = retryAfterMs(response.headers?.get?.('retry-after'), nowMs());
      throw error;
    }
    const text = await response.text();
    return parseMcpResponse(text, response.headers?.get?.('content-type') || '', 2);
  }

  if (!response.ok) {
    const error = new Error(`AGY MCP HTTP ${response.status}`);
    error.retryAfterMs = retryAfterMs(response.headers?.get?.('retry-after'), nowMs());
    throw error;
  }
  const text = await response.text();
  return parseMcpResponse(text, response.headers?.get?.('content-type') || '', 1);
};

export const validateAgyTimelineResult = (result) => {
  const structured = result?.structuredContent;
  if (!structured || !Array.isArray(structured.events)) {
    throw new Error('Invalid AGY MCP timeline payload: missing structuredContent.events');
  }
  const verified = structured.events.filter(
    (item) => item && (item.verification_status === undefined || item.verification_status === 'verified')
  );
  const events = verified.map((item) => {
    if (typeof item.id !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(item.id)
      || !Number.isFinite(Date.parse(item.announced_at))) {
      throw new Error('Invalid AGY reset event');
    }
    if (item.source_url && !/^https:\/\//.test(item.source_url)) {
      throw new Error('Invalid AGY reset source URL');
    }
    const summary = typeof item.summary === 'string'
      ? item.summary
      : (item.summary?.zh || item.summary?.en || '');
    return {
      id: item.id,
      reset_type: 'verified',
      announced_at: item.announced_at,
      author_handle: typeof item.author_handle === 'string' ? item.author_handle : '',
      models: Array.isArray(item.models)
        ? item.models.filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim())
        : [],
      audience: Array.isArray(item.audience)
        ? item.audience.filter((a) => typeof a === 'string' && a.trim()).map((a) => a.trim())
        : [],
      reason_tags: Array.isArray(item.reason_tags)
        ? item.reason_tags.filter((r) => typeof r === 'string' && r.trim()).map((r) => r.trim())
        : [],
      summary,
      quote: typeof item.quote === 'string' ? item.quote : '',
      source_url: typeof item.source_url === 'string' ? item.source_url : '',
      gap_days_from_previous: Number.isFinite(item.gap_days_from_previous) ? item.gap_days_from_previous : null
    };
  });
  return { events, totalMatched: structured.total_matched };
};

export const fetchAgyResets = async ({ config, state, fetchImpl = fetch, now = Date.now(), signal }) => {
  const url = config.agyResetsMcpUrl || DEFAULT_MCP_URL;
  const timeoutMs = config.agyResetsTimeoutMs || 15000;
  const firstResult = await callMcpTool({
    url,
    name: 'get_reset_timeline',
    args: { limit: 50, locale: 'zh' },
    fetchImpl,
    signal,
    timeoutMs,
    nowMs: () => now
  });
  const firstPage = validateAgyTimelineResult(firstResult);
  const collected = new Map(firstPage.events.map((event) => [eventKey(event), event]));

  if (!state.initialized_at && Number.isInteger(firstPage.totalMatched) && firstPage.totalMatched > collected.size) {
    let cursorDate = firstPage.events
      .map((event) => Date.parse(event.announced_at))
      .reduce((min, ts) => Math.min(min, ts), Infinity);
    for (let page = 0; page < 5 && Number.isFinite(cursorDate); page += 1) {
      const toDate = new Date(cursorDate).toISOString().slice(0, 10);
      const nextResult = await callMcpTool({
        url,
        name: 'get_reset_timeline',
        args: { limit: 50, to: toDate, locale: 'zh' },
        fetchImpl,
        signal,
        timeoutMs,
        nowMs: () => now
      });
      const nextPage = validateAgyTimelineResult(nextResult);
      const beforeSize = collected.size;
      for (const event of nextPage.events) {
        collected.set(eventKey(event), event);
      }
      if (collected.size === beforeSize || nextPage.events.length === 0) break;
      const oldestNext = nextPage.events
        .map((event) => Date.parse(event.announced_at))
        .reduce((min, ts) => Math.min(min, ts), Infinity);
      if (!Number.isFinite(oldestNext) || oldestNext >= cursorDate) break;
      cursorDate = oldestNext;
      if (collected.size >= firstPage.totalMatched) break;
    }
  }

  const events = [...collected.values()].sort((a, b) => Date.parse(a.announced_at) - Date.parse(b.announced_at));
  return { events, etag: '' };
};

export const buildAgyResetMessage = (event) => {
  const models = Array.isArray(event.models) && event.models.length > 0 ? event.models : ['Gemini'];
  const audience = Array.isArray(event.audience) && event.audience.length > 0 ? event.audience : ['everyone'];
  const reasons = Array.isArray(event.reason_tags) ? event.reason_tags : [];

  const modelsHeadline = models.map((item) => MODEL_LABELS[item] || item).join(' / ');
  const audienceBadge = audience.includes('everyone')
    ? '全员可用'
    : (audience.includes('paid plans') ? '仅付费方案' : audience.join(' / '));
  const audienceLabel = audience.map((item) => AUDIENCE_LABELS[item] || item).join('、');
  const modelsLabel = models.map((item) => MODEL_LABELS[item] || item).join('、');
  const reasonsLabel = reasons.length > 0
    ? reasons.map((item) => REASON_LABELS[item] || item).join('、')
    : '官方公告';
  const gapSuffix = Number.isFinite(event.gap_days_from_previous)
    ? `｜距上次重置：${event.gap_days_from_previous} 天`
    : '';
  const summary = (event.summary || event.quote || '官方已发布配额重置。').slice(0, 500);
  const author = event.author_handle ? event.author_handle : '官方渠道';

  const lines = [
    `🚀 AGY 配额重置提醒｜${modelsHeadline}（${audienceBadge}）`,
    summary,
    '',
    `• 公告时间：${formatBeijingTime(event.announced_at)}`,
    `• 适用范围：${audienceLabel}｜模型池：${modelsLabel}`,
    `• 触发原因：${reasonsLabel}${gapSuffix}`,
    `• 发布账号：${author}`,
    ''
  ];

  if (event.quote) {
    lines.push('原推内容：', event.quote.slice(0, 2000), '');
  }

  lines.push(
    `原推链接：${event.source_url || '未附链接'}`,
    '数据来源：Antigravity Resets https://antigravityreset.online/zh/（CC BY 4.0）',
    '实际额度刷新请以你的 Antigravity 客户端状态为准。'
  );
  return lines.join('\n');
};

export const runAgyResetCycle = async ({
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
  pollMs: config.agyResetsPollMs,
  jitterMs: config.agyResetsJitterMs,
  fetchEvents: fetchAgyResets,
  buildMessage: buildAgyResetMessage,
  fetchImpl,
  send,
  nowMs,
  random,
  signal
});

export const startAgyResetMonitor = (config, { isBusy = () => false, log = console.log } = {}) => startMonitor({
  enabled: config.agyResetsEnabled,
  label: 'AGY reset monitor',
  config,
  createStore: () => createResetStore(config, { source: 'agy' }),
  pollMs: config.agyResetsPollMs,
  jitterMs: config.agyResetsJitterMs,
  fetchEvents: fetchAgyResets,
  buildMessage: buildAgyResetMessage,
  isBusy,
  log
});
