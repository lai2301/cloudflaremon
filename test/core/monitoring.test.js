/**
 * Tests for per-service KV aggregation in monitoring.js.
 * The aggregateLatestKeys helper is extracted from checkHeartbeatStaleness
 * so it can be unit-tested without the full cron machinery (notification
 * dispatch, fetch stubs, service config, etc.).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { aggregateLatestKeys, checkHeartbeatStaleness } from '../../src/core/monitoring.js';

describe('checkHeartbeatStaleness dual-write KV keys', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('writes monitor:summary, monitor:data (dual-write), and uptime:<id> after cron runs', async () => {
    // Seed a recent heartbeat for a known service so it shows as 'up'.
    const recentTs = new Date(Date.now() - 30_000).toISOString(); // 30 s ago, within threshold
    await env.HEARTBEAT_LOGS.put('latest:gmk-m6', recentTs);

    await checkHeartbeatStaleness(env);

    // monitor:summary must exist and parse to a summary object
    const summaryRaw = await env.HEARTBEAT_LOGS.get('monitor:summary');
    expect(summaryRaw).not.toBeNull();
    const summary = JSON.parse(summaryRaw);
    expect(summary).toHaveProperty('totalServices');
    expect(typeof summary.totalServices).toBe('number');

    // monitor:data must still exist (dual-write preserved)
    const dataRaw = await env.HEARTBEAT_LOGS.get('monitor:data');
    expect(dataRaw).not.toBeNull();
    const data = JSON.parse(dataRaw);
    expect(data).toHaveProperty('summary');
    expect(data).toHaveProperty('uptime');

    // At least the seeded service should have a per-service uptime key
    const uptimeRaw = await env.HEARTBEAT_LOGS.get('uptime:gmk-m6');
    expect(uptimeRaw).not.toBeNull();
    const uptimeData = JSON.parse(uptimeRaw);
    expect(uptimeData).toHaveProperty('days');
  });
});

describe('aggregateLatestKeys', () => {
  // Case 4: pre-seeded per-service keys are merged into monitor:latest
  it('merges latest:* keys into monitor:latest', async () => {
    const tsA = '2026-05-27T10:00:00.000Z';
    const tsB = '2026-05-27T11:00:00.000Z';
    await env.HEARTBEAT_LOGS.put('latest:svc-a', tsA);
    await env.HEARTBEAT_LOGS.put('latest:svc-b', tsB);

    await aggregateLatestKeys(env);

    const raw = await env.HEARTBEAT_LOGS.get('monitor:latest');
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw);
    expect(parsed['svc-a']).toBe(tsA);
    expect(parsed['svc-b']).toBe(tsB);
  });

  // Case 5: aggregated (per-service) wins over stale blob; unrelated keys preserved
  it('aggregated wins over stale blob entry; unrelated blob keys are preserved', async () => {
    const staleTs = '2026-05-27T08:00:00.000Z';
    const freshTs = '2026-05-27T10:00:00.000Z';
    const untouchedTs = '2026-05-27T09:00:00.000Z';

    // Seed the legacy blob with stale svc-a and an unrelated svc-c
    await env.HEARTBEAT_LOGS.put(
      'monitor:latest',
      JSON.stringify({ 'svc-a': staleTs, 'svc-c': untouchedTs })
    );
    // Seed a newer per-service key for svc-a (should win)
    await env.HEARTBEAT_LOGS.put('latest:svc-a', freshTs);
    // svc-c has no per-service key

    await aggregateLatestKeys(env);

    const raw = await env.HEARTBEAT_LOGS.get('monitor:latest');
    const parsed = JSON.parse(raw);

    // aggregated wins: freshTs, not staleTs
    expect(parsed['svc-a']).toBe(freshTs);
    // svc-c preserved from existing blob
    expect(parsed['svc-c']).toBe(untouchedTs);
  });
});

describe('monitoring pipeline heartbeat', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('accepts a cluster check-in, detects a missed interval and sends recovery independently of nodes', async () => {
    const { handleHeartbeat } = await import('../../src/handlers/heartbeat.js');
    const bindings = {
      HEARTBEAT_LOGS: env.HEARTBEAT_LOGS,
      API_KEYS: JSON.stringify({ 'k3s-cluster': 'test-only' }),
      NOTIFICATION_TELEGRAM_BOT_BOTTOKEN: 'fake',
      NOTIFICATION_TELEGRAM_BOT_CHATID: 'fake'
    };
    const send = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', send);
    const id = 'monitoring-pipeline';
    const checkIn = async () => {
      const request = new Request('https://example.org/api/heartbeat', {
        method: 'POST',
        headers: { Authorization: 'Bearer test-only', 'Content-Type': 'application/json' },
        body: JSON.stringify({ services: [{ serviceId: id }, { serviceId: 'um760' }] })
      });
      expect((await handleHeartbeat(request, bindings)).status).toBe(200);
    };
    await checkIn();
    const first = await checkHeartbeatStaleness(bindings);
    expect(first.find(r => r.serviceId === id)).toMatchObject({ status: 'up', stalenessThreshold: 900000 });
    expect(first.find(r => r.serviceId === 'unraid-n1').stalenessThreshold).toBe(300000);
    expect(send).not.toHaveBeenCalled();

    const ago = seconds => new Date(Date.now() - seconds * 1000).toISOString();
    await env.HEARTBEAT_LOGS.put('latest:um760', ago(610));
    await env.HEARTBEAT_LOGS.put('latest:' + id, ago(901));
    const stale = await checkHeartbeatStaleness(bindings);
    expect(stale.find(r => r.serviceId === 'um760').status).toBe('up');
    expect(stale.find(r => r.serviceId === id).status).toBe('down');
    await checkHeartbeatStaleness(bindings);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toContain('api.telegram.org/');
    expect(JSON.parse(send.mock.calls[0][1].body).text).toMatch(/monitoring pipeline/i);

    const key = 'notifications:previous_status';
    const previous = JSON.parse(await env.HEARTBEAT_LOGS.get(key));
    previous[id].lastAlert -= 600000;
    await env.HEARTBEAT_LOGS.put(key, JSON.stringify(previous));
    await checkIn();
    await checkHeartbeatStaleness(bindings);
    expect(send).toHaveBeenCalledTimes(2);
    const history = JSON.parse(await env.HEARTBEAT_LOGS.get('recent:alerts'));
    expect(history.map(a => [a.serviceId, a.status])).toEqual([[id, 'up'], [id, 'down']]);
  });
});
