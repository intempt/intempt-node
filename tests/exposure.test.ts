import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import nock from 'nock';
import { ExposureQueue } from '../src/exposure';
import { resolveConfig } from '../src/config';
import { SourceTokenCredentials } from '../src/source-token';
import { Transport } from '../src/transport';
import { HOST, ORIGIN, SHORT_TOKEN, setupNock, testLogger } from './helpers';

setupNock();

function queue(intervalMs = 60_000) {
  const config = resolveConfig({ token: SHORT_TOKEN, host: HOST, logger: testLogger() });
  const transport = new Transport(config, new SourceTokenCredentials(SHORT_TOKEN));
  return {
    q: new ExposureQueue({ transport, config: () => config, intervalMs }),
    transport,
  };
}

function capture(status = 200) {
  const bodies: Array<Record<string, unknown>> = [];
  nock(ORIGIN)
    .persist()
    .post('/v1/expose')
    .reply(status, function (_u, b) {
      bodies.push(b as Record<string, unknown>);
      return { results: [] };
    });
  return bodies;
}

const who = { identification: { userId: 'u1' }, sessionId: 's1' };

describe('ExposureQueue', () => {
  it('sends nothing until flushed, then one batch', async () => {
    const bodies = capture();
    const { q, transport } = queue();
    q.add(who, { experienceId: 1, variantId: 2 });
    q.add(who, { key: 'f', variationId: 9 });
    expect(bodies).toHaveLength(0);
    await q.close();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({
      identification: { userId: 'u1' },
      sessionId: 's1',
      exposures: [
        { experienceId: 1, variantId: 2 },
        { key: 'f', variationId: 9 },
      ],
    });
    transport.destroy();
  });

  it('flushes at 100 items', async () => {
    const bodies = capture();
    const { q, transport } = queue();
    for (let i = 0; i < 100; i++) q.add(who, { experienceId: i, variantId: 1 });
    await q.flush();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.exposures).toHaveLength(100);
    await q.close();
    transport.destroy();
  });

  it('splits 101 items into 100 + 1', async () => {
    const bodies = capture();
    const { q, transport } = queue();
    for (let i = 0; i < 101; i++) q.add(who, { experienceId: i, variantId: 1 });
    await q.close();
    expect(bodies.map((b) => (b.exposures as unknown[]).length).sort()).toEqual([1, 100]);
    transport.destroy();
  });

  it('groups by identification and session', async () => {
    const bodies = capture();
    const { q, transport } = queue();
    q.add(who, { experienceId: 1, variantId: 1 });
    q.add({ identification: { userId: 'u2' } }, { experienceId: 1, variantId: 1 });
    await q.close();
    expect(bodies).toHaveLength(2);
    transport.destroy();
  });

  it('flushes on the timer', async () => {
    const bodies = capture();
    const { q, transport } = queue(20);
    q.add(who, { experienceId: 1, variantId: 1 });
    await new Promise((r) => setTimeout(r, 120));
    expect(bodies).toHaveLength(1);
    await q.close();
    transport.destroy();
  });

  it('sends nothing after close and never throws on a failed send', async () => {
    const bodies = capture(500);
    const { q, transport } = queue();
    q.add(who, { experienceId: 1, variantId: 1 });
    await expect(q.close()).resolves.toBeUndefined();
    q.add(who, { experienceId: 2, variantId: 1 });
    await q.flush();
    expect(bodies.length).toBeLessThanOrEqual(1 + 3);
    const n = bodies.length;
    await q.flush();
    expect(bodies.length).toBe(n);
    transport.destroy();
  });

  it('sends nothing for an add() made while close() is still flushing', async () => {
    const bodies = capture();
    const { q } = queue();
    q.add(who, { experienceId: 1, variantId: 2 });
    const closing = q.close();
    q.add(who, { experienceId: 3, variantId: 4 });
    await closing;
    await q.flush();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.exposures).toEqual([{ experienceId: 1, variantId: 2 }]);
  });

  it('keeps a batch that never left the machine and sends it on the next flush', async () => {
    nock.enableNetConnect('127.0.0.1');
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise((r) => probe.close(r));

    const config = resolveConfig({
      token: SHORT_TOKEN,
      host: `127.0.0.1:${port}`,
      protocol: 'http',
      logger: testLogger(),
    });
    const transport = new Transport(config, new SourceTokenCredentials(SHORT_TOKEN));
    const q = new ExposureQueue({ transport, config: () => config, intervalMs: 60_000 });
    q.add(who, { key: 'f1', variationId: 1 });
    await q.flush();

    const bodies: Array<{ exposures: Array<{ key: string }> }> = [];
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        bodies.push(JSON.parse(raw));
        res.writeHead(202).end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
    try {
      await q.flush();
    } finally {
      await new Promise((r) => server.close(r));
      transport.destroy();
      nock.disableNetConnect();
    }
    expect(bodies.map((b) => b.exposures.map((e) => e.key))).toEqual([['f1']]);
  });

  it('splits a requeued batch merged with new adds into posts of at most 100', async () => {
    nock.enableNetConnect('127.0.0.1');
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise((r) => probe.close(r));
    const config = resolveConfig({
      token: SHORT_TOKEN,
      host: `127.0.0.1:${port}`,
      protocol: 'http',
      logger: testLogger(),
    });
    const transport = new Transport(config, new SourceTokenCredentials(SHORT_TOKEN));
    const q = new ExposureQueue({ transport, config: () => config, intervalMs: 60_000 });
    for (let i = 0; i < 60; i++) q.add(who, { key: `a${i}`, variationId: 1 });
    const failing = q.flush();
    for (let i = 0; i < 60; i++) q.add(who, { key: `b${i}`, variationId: 1 });
    await failing;

    const sizes: number[] = [];
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        sizes.push(JSON.parse(raw).exposures.length);
        res.writeHead(202).end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
    try {
      await q.flush();
    } finally {
      await new Promise((r) => server.close(r));
      transport.destroy();
      nock.disableNetConnect();
    }
    expect(Math.max(...sizes)).toBeLessThanOrEqual(100);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(120);
  });

  it('stops requeueing an unreached batch after a few attempts and warns once', async () => {
    nock.enableNetConnect('127.0.0.1');
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise((r) => probe.close(r));
    const logger = testLogger();
    const config = resolveConfig({
      token: SHORT_TOKEN,
      host: `127.0.0.1:${port}`,
      protocol: 'http',
      logger,
    });
    const transport = new Transport(config, new SourceTokenCredentials(SHORT_TOKEN));
    const q = new ExposureQueue({ transport, config: () => config, intervalMs: 60_000 });
    q.add(who, { key: 'f1', variationId: 1 });
    try {
      for (let i = 0; i < 6; i++) await q.flush();
      expect(
        logger.calls.warn.filter((c) => String(c[0]).includes('dropped')),
      ).toHaveLength(1);
    } finally {
      transport.destroy();
      nock.disableNetConnect();
    }
  });

  it('drops a batch the server answered with an error', async () => {
    capture(500);
    const { q } = queue();
    q.add(who, { key: 'f1', variationId: 1 });
    await q.flush();
    const bodies = capture(202);
    await q.flush();
    expect(bodies).toHaveLength(0);
  });
});
