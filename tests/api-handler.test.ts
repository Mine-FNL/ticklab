/**
 * Unit tests for lib/api/handler — the shared route factory.
 *
 * Existing route tests cover the happy-path of body-sourced routes; this
 * file targets the remaining branches: query coercion + Zod validation,
 * body parsing failures, non-Zod parse errors, rate limiting, caching,
 * client-vs-server error mapping, request ids, and metrics recording.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { z } from 'zod';

import { apiHandler, apiOk, apiFail, apiConfig } from '../lib/api/handler';
import { invalidate } from '../lib/api/cache';
import {
  renderPrometheusMetrics,
  __resetMetricsForTests,
} from '../lib/api/metrics';

function makeRequest(url: string, init?: RequestInit): NextRequest {
  return new NextRequest(new Request(url, init));
}

function postJson(url: string, body: string, headers: Record<string, string> = {}): NextRequest {
  return makeRequest(url, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

beforeEach(() => {
  __resetMetricsForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('apiConfig / apiOk / apiFail', () => {
  it('apiConfig forces dynamic rendering on the nodejs runtime', () => {
    expect(apiConfig()).toEqual({ dynamic: 'force-dynamic', runtime: 'nodejs' });
  });

  it('apiOk serialises data with the given status and headers', async () => {
    const res = apiOk({ ok: 1 }, { status: 201, headers: { 'x-extra': 'yes' } });
    expect(res.status).toBe(201);
    expect(res.headers.get('x-extra')).toBe('yes');
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({ ok: 1 });
  });

  it('apiFail wraps the error envelope with the given status', async () => {
    const res = apiFail(418, {
      error: 'teapot',
      message: 'short and stout',
      requestId: 'req_x',
    });
    expect(res.status).toBe(418);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({
      error: 'teapot',
      message: 'short and stout',
      requestId: 'req_x',
    });
  });
});

describe('apiHandler — query source', () => {
  it('coerces numeric and boolean query values and forwards typed params', async () => {
    const schema = z.object({
      page: z.number().int(),
      ratio: z.number(),
      negative: z.number(),
      active: z.boolean(),
      disabled: z.boolean(),
      name: z.string(),
    });
    const seen: Array<{ requestId: string }> = [];
    const handle = apiHandler({
      name: 'test.query.coerce',
      schema,
      handler: async ({ params, requestId }) => {
        seen.push({ requestId });
        return { params };
      },
    });

    const res = await handle(
      makeRequest(
        'http://localhost/api/test?page=3&ratio=1.5&negative=-4&active=true&disabled=false&name=weth',
      ),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      params: {
        page: 3,
        ratio: 1.5,
        negative: -4,
        active: true,
        disabled: false,
        name: 'weth',
      },
    });
    expect(seen).toHaveLength(1);
    expect(res.headers.get('x-request-id')).toBe(seen[0].requestId);
    expect(seen[0].requestId).toMatch(/^req_[0-9a-z]+_[0-9a-z]+$/);
  });

  it('leaves non-coercible query values as strings', async () => {
    const schema = z.object({
      scientific: z.string(),
      leadingDot: z.string(),
      mixedCaseBool: z.string(),
    });
    const handle = apiHandler({
      name: 'test.query.strings',
      schema,
      handler: async ({ params }) => ({ params }),
    });

    const res = await handle(
      makeRequest('http://localhost/api/test?scientific=1e3&leadingDot=.5&mixedCaseBool=True'),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      params: { scientific: '1e3', leadingDot: '.5', mixedCaseBool: 'True' },
    });
  });

  it('rejects a numeric-looking query value when the schema expects a string', async () => {
    const handle = apiHandler({
      name: 'test.query.numeric-string',
      schema: z.object({ code: z.string() }),
      handler: async () => ({ ok: true }),
    });

    const res = await handle(makeRequest('http://localhost/api/test?code=123'));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('invalid_request');
    expect(body.message).toBe('Request did not match expected schema');
    expect(body.details.fieldErrors.code).toBeDefined();
    expect(body.requestId).toMatch(/^req_/);
  });

  it('passes undefined params when the schema is null', async () => {
    const handle = apiHandler({
      name: 'test.query.noschema',
      schema: null,
      handler: async ({ params }) => ({ hasParams: params !== undefined }),
    });

    const res = await handle(makeRequest('http://localhost/api/test?x=1&y=true'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ hasParams: false });
  });

  it('passes the request, parsed params and requestId to the handler; ids are unique', async () => {
    const observed: Array<{ request: NextRequest; params: unknown; requestId: string }> = [];
    const handle = apiHandler({
      name: 'test.query.context',
      schema: z.object({ n: z.number() }),
      handler: async ({ request, params, requestId }) => {
        observed.push({ request, params, requestId });
        return { n: (params as { n: number }).n };
      },
    });

    const req1 = makeRequest('http://localhost/api/ctx?n=5');
    const res1 = await handle(req1);
    const res2 = await handle(makeRequest('http://localhost/api/ctx?n=6'));

    expect(await res1.json()).toEqual({ n: 5 });
    expect(await res2.json()).toEqual({ n: 6 });
    expect(observed[0].request).toBe(req1);
    expect(observed[0].params).toEqual({ n: 5 });
    expect(observed[0].requestId).toBe(res1.headers.get('x-request-id'));
    expect(observed[1].requestId).toBe(res2.headers.get('x-request-id'));
    expect(observed[0].requestId).not.toBe(observed[1].requestId);
  });

  it('maps a non-Zod Error thrown by query schema.parse to 400 bad_request', async () => {
    const schema = {
      parse: () => {
        throw new Error('schema exploded');
      },
    } as unknown as z.ZodTypeAny;
    const handle = apiHandler({
      name: 'test.query.parse-error',
      schema,
      handler: async () => ({ ok: true }),
    });

    const res = await handle(makeRequest('http://localhost/api/test?x=1'));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('bad_request');
    expect(body.message).toBe('schema exploded');
    expect(body.requestId).toMatch(/^req_/);
  });

  it('stringifies a non-Error throw from query validation', async () => {
    const schema = {
      parse: () => {
        throw 'raw-string';
      },
    } as unknown as z.ZodTypeAny;
    const handle = apiHandler({
      name: 'test.query.throw-string',
      schema,
      handler: async () => ({ ok: true }),
    });

    const res = await handle(makeRequest('http://localhost/api/test?x=1'));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: 'bad_request',
      message: 'raw-string',
    });
  });
});

describe('apiHandler — body source', () => {
  it('parses a valid JSON body through the schema (applying defaults)', async () => {
    const schema = z.object({
      count: z.number().int(),
      label: z.string().default('x'),
    });
    const handle = apiHandler({
      name: 'test.body.valid',
      schema,
      source: 'body',
      handler: async ({ params }) => ({ params }),
    });

    const res = await handle(
      postJson('http://localhost/api/test', JSON.stringify({ count: 2 })),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ params: { count: 2, label: 'x' } });
  });

  it('returns 400 invalid_request with zod details for a schema mismatch', async () => {
    const handle = apiHandler({
      name: 'test.body.invalid',
      schema: z.object({ count: z.number() }),
      source: 'body',
      handler: async () => ({ ok: true }),
    });

    const res = await handle(
      postJson('http://localhost/api/test', JSON.stringify({ count: 'two' })),
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('invalid_request');
    expect(body.details.fieldErrors.count).toBeDefined();
  });

  it('treats malformed JSON as an empty object before schema validation', async () => {
    const handle = apiHandler({
      name: 'test.body.malformed-schema',
      schema: z.object({ count: z.number() }),
      source: 'body',
      handler: async () => ({ ok: true }),
    });

    const res = await handle(postJson('http://localhost/api/test', '{not-json'));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('invalid_request');
    expect(body.details.fieldErrors.count).toBeDefined();
  });

  it('passes the raw JSON body through when the schema is null', async () => {
    const handle = apiHandler({
      name: 'test.body.raw',
      schema: null,
      source: 'body',
      handler: async ({ params }) => ({ params }),
    });

    const res = await handle(
      postJson(
        'http://localhost/api/test',
        JSON.stringify({ any: [1, 2], nested: { a: true } }),
      ),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ params: { any: [1, 2], nested: { a: true } } });
  });

  it('falls back to {} when the body is malformed and no schema is configured', async () => {
    const handle = apiHandler({
      name: 'test.body.raw-malformed',
      schema: null,
      source: 'body',
      handler: async ({ params }) => ({ params }),
    });

    const res = await handle(postJson('http://localhost/api/test', '{oops'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ params: {} });
  });

  it('maps a non-Zod body schema.parse error to 400 bad_request', async () => {
    const schema = {
      parse: () => {
        throw new Error('body exploded');
      },
    } as unknown as z.ZodTypeAny;
    const handle = apiHandler({
      name: 'test.body.parse-error',
      schema,
      source: 'body',
      handler: async () => ({ ok: true }),
    });

    const res = await handle(postJson('http://localhost/api/test', '{}'));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: 'bad_request',
      message: 'body exploded',
    });
  });
});

describe('apiHandler — rate limiting', () => {
  it('allows up to capacity then returns 429 with Retry-After', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const routeName = 'test.ratelimit.burst';
    const handler = vi.fn(async () => ({ ok: true }));
    const handle = apiHandler({
      name: routeName,
      schema: null,
      rateLimit: { capacity: 2, refillPerMs: 1 / 60_000 },
      handler,
    });
    const make = () =>
      makeRequest('http://localhost/api/test', {
        headers: { 'x-forwarded-for': '203.0.113.7' },
      });

    const r1 = await handle(make());
    const r2 = await handle(make());
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(2);

    const r3 = await handle(make());
    expect(r3.status).toBe(429);
    expect(r3.headers.get('Retry-After')).toBe('60');
    const body = await r3.json();
    expect(body.error).toBe('rate_limited');
    expect(body.message).toBe('Too many requests for ' + routeName);
    expect(body.suggestion).toBe('Retry after 60000ms');
    expect(body.requestId).toMatch(/^req_/);
    // Denied requests never reach the route handler.
    expect(handler).toHaveBeenCalledTimes(2);

    const metrics = renderPrometheusMetrics();
    expect(metrics).toContain(
      'ticklab_http_requests_total{route="' + routeName + '",method="GET",status_class="2xx"} 2',
    );
    expect(metrics).toContain(
      'ticklab_http_requests_total{route="' + routeName + '",method="GET",status_class="4xx"} 1',
    );
  });

  it('isolates rate limit buckets per client IP', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const handle = apiHandler({
      name: 'test.ratelimit.ip',
      schema: null,
      rateLimit: { capacity: 1, refillPerMs: 1 / 60_000 },
      handler: async () => ({ ok: true }),
    });
    const withIp = (ip: string) =>
      makeRequest('http://localhost/api/test', {
        headers: { 'x-forwarded-for': ip + ', 10.0.0.1' },
      });

    expect((await handle(withIp('198.51.100.1'))).status).toBe(200);
    expect((await handle(withIp('198.51.100.1'))).status).toBe(429);
    expect((await handle(withIp('198.51.100.2'))).status).toBe(200);
  });
});

describe('apiHandler — caching', () => {
  it('caches handler results by route name, URL and parsed params', async () => {
    const routeName = 'test.cache.params';
    let calls = 0;
    const handle = apiHandler({
      name: routeName,
      schema: z.object({ id: z.number() }),
      cacheTtlMs: 60_000,
      handler: async ({ params }) => {
        calls++;
        return { id: (params as { id: number }).id, call: calls };
      },
    });

    try {
      const first = await handle(makeRequest('http://localhost/api/items?id=1'));
      const second = await handle(makeRequest('http://localhost/api/items?id=1'));
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(await first.json()).toEqual({ id: 1, call: 1 });
      expect(await second.json()).toEqual({ id: 1, call: 1 });
      expect(calls).toBe(1);
      // Every request still gets its own request id header.
      expect(second.headers.get('x-request-id')).not.toBe(first.headers.get('x-request-id'));

      const third = await handle(makeRequest('http://localhost/api/items?id=2'));
      expect(await third.json()).toEqual({ id: 2, call: 2 });
      expect(calls).toBe(2);
    } finally {
      invalidate(routeName);
    }
  });

  it('distinguishes cached body requests by their parsed params', async () => {
    const routeName = 'test.cache.body';
    let calls = 0;
    const handle = apiHandler({
      name: routeName,
      schema: z.object({ q: z.string() }),
      source: 'body',
      cacheTtlMs: 60_000,
      handler: async ({ params }) => {
        calls++;
        return { q: (params as { q: string }).q, call: calls };
      },
    });
    const send = (q: string) =>
      handle(postJson('http://localhost/api/search', JSON.stringify({ q })));

    try {
      const a1 = await send('eth');
      const a2 = await send('eth');
      const b1 = await send('btc');
      expect(await a1.json()).toEqual({ q: 'eth', call: 1 });
      expect(await a2.json()).toEqual({ q: 'eth', call: 1 });
      expect(await b1.json()).toEqual({ q: 'btc', call: 2 });
      expect(calls).toBe(2);
    } finally {
      invalidate(routeName);
    }
  });

  it('falls back to a timestamp cache key when params cannot be JSON-serialised', async () => {
    const routeName = 'test.cache.circular';
    let calls = 0;
    const handle = apiHandler({
      name: routeName,
      schema: null,
      source: 'body',
      cacheTtlMs: 60_000,
      handler: async () => ({ call: ++calls }),
    });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const fakeRequest = {
      headers: new Headers({ 'x-forwarded-for': '192.0.2.1' }),
      nextUrl: { pathname: '/api/circular', search: '?x=1' },
      method: 'POST',
      json: async () => circular,
    } as unknown as NextRequest;

    try {
      const res = await handle(fakeRequest);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ call: 1 });
      expect(calls).toBe(1);
    } finally {
      invalidate(routeName);
    }
  });
});

describe('apiHandler — error mapping', () => {
  it.each(['Pool not found', 'invalid tick range', 'Unsupported chain: 56'])(
    'maps %s to 404 not_found',
    async (message) => {
      const handle = apiHandler({
        name: 'test.err.notfound',
        schema: null,
        handler: async () => {
          throw new Error(message);
        },
      });
      const res = await handle(makeRequest('http://localhost/api/test'));
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error).toBe('not_found');
      expect(body.message).toBe(message);
      expect(body.suggestion).toBe('Check inputs (chainId, addresses, poolId) and retry.');
      expect(body.requestId).toMatch(/^req_/);
    },
  );

  it('maps unexpected handler errors to 500 internal_error', async () => {
    const handle = apiHandler({
      name: 'test.err.internal',
      schema: null,
      handler: async () => {
        throw new Error('rpc exploded');
      },
    });
    const res = await handle(makeRequest('http://localhost/api/test'));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe('internal_error');
    expect(body.message).toBe('rpc exploded');
    expect(body.suggestion).toBe(
      'Server error — please retry. Check /api/health for status.',
    );
    expect(body.requestId).toMatch(/^req_/);
  });

  it('maps a thrown non-Error value to 500 and stringifies the message', async () => {
    const handle = apiHandler({
      name: 'test.err.non-error',
      schema: null,
      handler: async () => {
        throw 'kaboom';
      },
    });
    const res = await handle(makeRequest('http://localhost/api/test'));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe('internal_error');
    expect(body.message).toBe('kaboom');
  });
});

describe('apiHandler — metrics', () => {
  it('records route, method and status class for successful requests', async () => {
    const routeName = 'test.metrics.ok';
    const handle = apiHandler({
      name: routeName,
      schema: null,
      handler: async () => ({ ok: true }),
    });

    const res = await handle(
      postJson('http://localhost/api/metrics', '{}'),
    );
    expect(res.status).toBe(200);
    expect(renderPrometheusMetrics()).toContain(
      'ticklab_http_requests_total{route="' + routeName + '",method="POST",status_class="2xx"} 1',
    );
  });

  it('records a 5xx status class for handler failures', async () => {
    const routeName = 'test.metrics.fail';
    const handle = apiHandler({
      name: routeName,
      schema: null,
      handler: async () => {
        throw new Error('boom');
      },
    });

    const res = await handle(makeRequest('http://localhost/api/metrics'));
    expect(res.status).toBe(500);
    expect(renderPrometheusMetrics()).toContain(
      'ticklab_http_requests_total{route="' + routeName + '",method="GET",status_class="5xx"} 1',
    );
  });

  it('still returns the response when reading metrics labels throws', async () => {
    const routeName = 'test.metrics.label-throws';
    const handle = apiHandler({
      name: routeName,
      schema: null,
      handler: async () => ({ ok: true }),
    });
    const fakeRequest = {
      headers: new Headers(),
      nextUrl: { pathname: '/api/metrics-throws', search: '' },
      get method(): string {
        throw new Error('method access exploded');
      },
    } as unknown as NextRequest;

    const res = await handle(fakeRequest);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    // recordMetric never completed, and the failure was swallowed.
    expect(renderPrometheusMetrics()).not.toContain('route="' + routeName + '"');
  });

  it('records a 5xx metric when an unexpected throw escapes the handler', async () => {
    const routeName = 'test.metrics.escape';
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {
      throw new Error('logger down');
    });
    const handle = apiHandler({
      name: routeName,
      schema: null,
      handler: async () => ({ ok: true }),
    });

    await expect(handle(makeRequest('http://localhost/api/metrics-escape'))).rejects.toThrow(
      'logger down',
    );
    expect(logSpy).toHaveBeenCalled();
    expect(renderPrometheusMetrics()).toContain(
      'ticklab_http_requests_total{route="' + routeName + '",method="GET",status_class="5xx"} 1',
    );
  });
});
