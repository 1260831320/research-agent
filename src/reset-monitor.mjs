import { sendFeishuText } from './feishu.mjs';

export const resetTargets = (config) => {
  const openIds = Array.isArray(config.feishuResetRecipientOpenIds)
    ? config.feishuResetRecipientOpenIds
    : (config.feishuRecipientOpenId ? [config.feishuRecipientOpenId] : []);
  const uniqueOpenIds = [...new Set(openIds)];
  if (!config.databaseUrl || !config.feishuEnabled || !config.feishuAppId || !config.feishuAppSecret
    || !/^oc_[\w]+$/.test(config.feishuRecipientChatId)
    || uniqueOpenIds.length === 0 || !uniqueOpenIds.every((id) => /^ou_[\w]+$/.test(id))) {
    throw new Error('Reset monitoring requires a database, Feishu credentials, a group chat_id and at least one personal open_id');
  }
  return [
    { type: 'chat_id', id: config.feishuRecipientChatId },
    ...uniqueOpenIds.map((id) => ({ type: 'open_id', id }))
  ];
};

export const retryAfterMs = (value, now) => {
  if (!value) return 0;
  const seconds = Number(value);
  return Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : Math.max(0, Date.parse(value) - now) || 0;
};

export const formatBeijingTime = (isoTimestamp) => {
  const time = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium'
  }).format(new Date(isoTimestamp));
  return `${time} 北京时间（UTC+8）`;
};

export const runMonitorCycle = async ({
  config,
  store,
  pollMs,
  jitterMs,
  fetchEvents,
  buildMessage,
  fetchImpl = fetch,
  send = sendFeishuText,
  nowMs = Date.now,
  random = Math.random,
  signal
}) => {
  const targets = resetTargets(config);
  return store.withLock(async (session) => {
    const state = await session.state();
    const now = nowMs();
    const pollDue = new Date(state.next_poll_at).getTime() <= now;
    let delayMs = pollDue
      ? pollMs + Math.floor(random() * jitterMs)
      : new Date(state.next_poll_at).getTime() - now;
    let pollError;
    let discovered = 0;
    if (pollDue) {
      try {
        const fetched = await fetchEvents({ config, state, fetchImpl, now, signal });
        discovered = fetched.events.length;
        await session.ingest(
          fetched.events,
          targets,
          !state.initialized_at,
          fetched.etag ?? '',
          new Date(now),
          new Date(now + delayMs)
        );
      } catch (error) {
        if (signal?.aborted) throw error;
        pollError = error.message;
        delayMs = Math.max(
          error.retryAfterMs || 0,
          Math.min(3_600_000, pollMs * 2 ** Math.min(state.failures + 1, 8))
        ) + Math.floor(random() * jitterMs);
        await session.pollFailed(error, new Date(now + delayMs));
      }
    }
    // A source outage must not prevent retrying an already discovered event.
    const deliveries = await session.dueDeliveries(new Date(nowMs()));
    let delivered = 0;
    for (const delivery of deliveries) {
      if (signal?.aborted) break;
      await session.attempt(delivery, new Date(nowMs()));
      let accepted = false;
      try {
        const requestSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
          : AbortSignal.timeout(15000);
        const messageId = await send(
          buildMessage(delivery.payload),
          config,
          { type: delivery.target_type, id: delivery.target_id },
          requestSignal,
          delivery.uuid
        );
        accepted = true;
        await session.delivered(delivery, messageId, new Date(nowMs()));
        delivered += 1;
      } catch (error) {
        // Failure to persist an accepted send is also uncertain, even if the
        // thrown error came from PostgreSQL rather than the HTTP client.
        error.deliveryUncertain = accepted || error.deliveryUncertain === true;
        const backoff = Math.min(3_600_000, 60000 * 2 ** Math.min(delivery.attempts, 6));
        await session.deliveryFailed(delivery, error, new Date(nowMs() + backoff));
      }
    }
    delayMs = Math.min(delayMs, await session.nextDeliveryDelay(nowMs()));
    return {
      status: pollError ? 'degraded' : pollDue ? 'ok' : 'waiting',
      delayMs,
      discovered,
      delivered,
      ...(pollError ? { error: pollError } : {})
    };
  });
};

export const startMonitor = ({
  enabled,
  label,
  config,
  createStore,
  pollMs,
  jitterMs,
  fetchEvents,
  buildMessage,
  isBusy = () => false,
  log = console.log
}) => {
  if (!enabled || config.dryRun) {
    return { snapshot: () => ({ enabled: false }), summary: async () => ({ enabled: false }), stop: async () => {} };
  }
  resetTargets(config);
  const store = createStore();
  const controller = new AbortController();
  let timer;
  let active;
  let snapshot = { enabled: true, status: 'starting' };
  const schedule = (delayMs) => {
    timer = setTimeout(tick, Math.max(1000, delayMs));
  };
  const tick = () => {
    active = (async () => {
      if (isBusy()) {
        snapshot = { enabled: true, status: 'deferred-for-research' };
        schedule(60000 + Math.random() * jitterMs);
        return;
      }
      try {
        const result = await runMonitorCycle({
          config,
          store,
          pollMs,
          jitterMs,
          fetchEvents,
          buildMessage,
          signal: controller.signal
        });
        snapshot = { enabled: true, ...result, checkedAt: new Date().toISOString() };
        if (result.status === 'degraded' || result.delivered) log(`${label}: ${JSON.stringify(result)}`);
        if (!controller.signal.aborted) schedule(result.delayMs);
      } catch (error) {
        snapshot = { enabled: true, status: 'failed', error: error.message };
        if (!controller.signal.aborted) {
          log(`${label} failed: ${error.message}`);
          schedule(pollMs + Math.random() * jitterMs);
        }
      }
    })();
  };
  schedule(Math.random() * jitterMs);
  return {
    snapshot: () => snapshot,
    summary: async () => ({ enabled: true, runtime: snapshot, ...await store.summary() }),
    async stop() {
      clearTimeout(timer);
      controller.abort();
      await active;
      await store.close();
    }
  };
};
