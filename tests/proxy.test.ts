import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import supertest from 'supertest';

// Mock HTTPS before importing proxy
jest.mock('https', () => {
  const originalHttps = jest.requireActual('https');
  return {
    ...originalHttps,
    request: jest.fn((url: any, options: any, callback?: any) => {
      const mockResponse: any = {
        // Tests can force an upstream failure by setting this before the request.
        statusCode: (globalThis as any).__mockUpstreamStatus || 200,
        headers: { 'content-type': 'application/json' },
        on: (event: string, handler: any) => {
          if (event === 'data') {
            setImmediate(() => handler(Buffer.from(JSON.stringify({ models: [] }))));
          }
          if (event === 'end') {
            setImmediate(() => handler());
          }
        },
        // proxyToGoogle pipes the upstream response straight to the client.
        pipe: (dest: any) => {
          setImmediate(() => {
            dest.write(Buffer.from(JSON.stringify({ models: [] })));
            dest.end();
          });
          return dest;
        },
      };
      if (callback) {
        setImmediate(() => callback(mockResponse));
      }
      return {
        on: () => {},
        write: () => {},
        end: () => {},
        setTimeout: () => {},
        destroy: () => {}
      };
    })
  };
});

import { startProxy, stopProxy } from '../src/proxy';
import { stopCleanupInterval } from '../src/proxy/shared';
import * as https from 'https';

const upstreamRequests = () => (https.request as unknown as jest.Mock).mock.calls.map((call) => String(call[0]));

describe('Proxy Server Integration', () => {
  let request: any;
  let port: number;

  beforeAll(async () => {
    // tests/setup-env.ts points FREE_ANTIGRAVITY_HOME at a temporary directory.
    fs.writeFileSync(
      path.join(process.env.FREE_ANTIGRAVITY_HOME!, 'models.json'),
      JSON.stringify({
        models: [
          {
            name: 'models/custom-test-model',
            displayName: 'Custom Test Model',
            provider: 'openai',
            apiKey: 'test-key',
            apiUrl: 'https://api.openai.com/v1/chat/completions',
            externalModelName: 'gpt-4o',
          },
        ],
      }),
    );
    port = await startProxy(0);
    request = supertest(`http://127.0.0.1:${port}`);
  });

  afterAll(async () => {
    await stopProxy();
    stopCleanupInterval();
  });

  test('Health check endpoint returns status ok', async () => {
    const res = await request.get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  test('Intercepts fetchAvailableModels and injects custom models', async () => {
    const res = await request.post('/v1internal:fetchAvailableModels');
    expect(res.status).toBe(200);
    
    // Expect the custom model to be merged in the output
    const models = res.body.models || [];
    const customExists = models.some((m: any) => m.displayName === 'Custom Test Model');
    expect(customExists).toBe(true);
    // Injected entries carry quotaInfo so concurrent runs are not aborted client-side (#14).
    const injected = models.find((m: any) => m.displayName === 'Custom Test Model');
    expect(injected.quotaInfo).toEqual({ remainingFraction: 1 });
  });

  // Subagent/background turns arrive with internal tier ids, bare tiers, or no model.
  // Forwarded to Google they burn quota and fail with 429 even on custom-model setups (#14).
  describe('background/subagent routing', () => {
    const generationBody = { request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } };

    beforeEach(() => {
      (https.request as unknown as jest.Mock).mockClear();
      delete (globalThis as any).__mockUpstreamStatus;
    });

    test('routes an internal tiered id to the configured custom model, never to Google', async () => {
      const res = await request
        .post('/v1internal:streamGenerateContent?alt=sse')
        .send({ model: 'gemini-4-hydrogen-tiered-high', ...generationBody });
      expect(res.status).toBe(200);
      const urls = upstreamRequests();
      expect(urls.some((u) => u.includes('googleapis.com'))).toBe(false);
      expect(urls.some((u) => u.includes('api.openai.com'))).toBe(true);
    });

    test('routes a model-less background request to the configured custom model', async () => {
      const res = await request.post('/v1internal:streamGenerateContent?alt=sse').send(generationBody);
      expect(res.status).toBe(200);
      const urls = upstreamRequests();
      expect(urls.some((u) => u.includes('googleapis.com'))).toBe(false);
      expect(urls.some((u) => u.includes('api.openai.com'))).toBe(true);
    });

    test('still forwards an explicit native Gemini selection to Google', async () => {
      const res = await request
        .post('/v1internal:streamGenerateContent?alt=sse')
        .send({ model: 'gemini-3-pro', ...generationBody });
      expect(res.status).toBe(200);
      expect(upstreamRequests().some((u) => u.includes('googleapis.com'))).toBe(true);
    });
  });

  describe('retrieveUserQuotaSummary', () => {
    beforeEach(() => {
      (https.request as unknown as jest.Mock).mockClear();
      delete (globalThis as any).__mockUpstreamStatus;
    });

    test('relays a healthy upstream response untouched', async () => {
      const res = await request.post('/v1internal:retrieveUserQuotaSummary').send({});
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ models: [] });
    });

    test('answers locally when upstream refuses, so custom-model runs are not blocked', async () => {
      (globalThis as any).__mockUpstreamStatus = 429;
      const res = await request.post('/v1internal:retrieveUserQuotaSummary').send({});
      expect(res.status).toBe(200);
      expect(res.body.quotaInfo).toEqual({ remainingFraction: 1 });
    });
  });

  test('verbose logging never prints credentials', async () => {
    const lines: string[] = [];
    const capture = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
    const spies = [
      jest.spyOn(console, 'log').mockImplementation(capture),
      jest.spyOn(console, 'debug').mockImplementation(capture),
    ];
    const previous = process.env.ANTIGRAVITY_DEBUG;
    process.env.ANTIGRAVITY_DEBUG = 'true';
    try {
      await request
        .post('/v1internal:fetchAvailableModels?key=query-secret-123')
        .set('Authorization', 'Bearer ya29.session-secret-456')
        .set('x-goog-api-key', 'header-secret-789')
        .set('x-custom', 'visible-value');
    } finally {
      if (previous === undefined) delete process.env.ANTIGRAVITY_DEBUG;
      else process.env.ANTIGRAVITY_DEBUG = previous;
      spies.forEach((spy) => spy.mockRestore());
    }
    const output = lines.join(' | ');
    expect(output).toContain('fetchAvailableModels');
    expect(output).toContain('visible-value');
    for (const secret of ['query-secret-123', 'ya29.session-secret-456', 'header-secret-789']) {
      expect(output).not.toContain(secret);
    }
  });

  // The proxy serves one native client (agy). A web page must not be able to use it.
  describe('local-only access', () => {
    const corsHeaders = ['access-control-allow-origin', 'access-control-allow-methods', 'access-control-allow-headers'];

    test.each(['https://attacker.example', 'null', 'http://127.0.0.1:1'])(
      'refuses a request whose Origin is %s',
      async (origin) => {
        const res = await request.post('/v1internal:fetchAvailableModels').set('Origin', origin);
        expect(res.status).toBe(403);
        for (const header of corsHeaders) expect(res.headers[header]).toBeUndefined();
      },
    );

    test('does not answer a cross-origin preflight', async () => {
      const res = await request
        .options('/v1internal:streamGenerateContent')
        .set('Origin', 'https://attacker.example')
        .set('Access-Control-Request-Method', 'POST');
      expect(res.status).toBe(403);
      for (const header of corsHeaders) expect(res.headers[header]).toBeUndefined();
    });

    test.each(['attacker.example', 'attacker.example:80', 'localhost'])(
      'refuses a Host header that is not this listener (%s)',
      async (host) => {
        const res = await request.get('/health').set('Host', host);
        expect(res.status).toBe(403);
      },
    );

    // Without this a refused agy would look exactly like "custom models do not appear".
    test('says in verbose mode which request it refused', async () => {
      const lines: string[] = [];
      const spy = jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(' ')));
      const previous = process.env.ANTIGRAVITY_DEBUG;
      process.env.ANTIGRAVITY_DEBUG = 'true';
      try {
        await request.get('/health').set('Host', 'attacker.example').set('Origin', 'https://attacker.example');
      } finally {
        if (previous === undefined) delete process.env.ANTIGRAVITY_DEBUG;
        else process.env.ANTIGRAVITY_DEBUG = previous;
        spy.mockRestore();
      }
      const refusal = lines.find((line) => /refused/i.test(line));
      expect(refusal).toBeDefined();
      expect(refusal).toContain('GET');
      expect(refusal).toContain('attacker.example');
    });

    test('never sends CORS headers, even to the local client', async () => {
      const res = await request.get('/health');
      expect(res.status).toBe(200);
      for (const header of corsHeaders) expect(res.headers[header]).toBeUndefined();
    });

    test('accepts localhost as the Host name and its own origin', async () => {
      const res = await request
        .get('/health')
        .set('Host', `localhost:${port}`)
        .set('Origin', `http://localhost:${port}`);
      expect(res.status).toBe(200);
    });

    // new URL('//host/x', upstream) would replace the upstream host.
    test.each(['//attacker.example/v1internal:x', '/\\attacker.example/x', 'http://attacker.example/x'])(
      'refuses the request target %s',
      async (target) => {
        const status = await new Promise<number>((resolve, reject) => {
          const req = http.request({ host: '127.0.0.1', port, path: target, method: 'GET', agent: false }, (res) => {
            res.resume();
            resolve(res.statusCode || 0);
          });
          req.setTimeout(2000, () => req.destroy(new Error('no response')));
          req.on('error', reject);
          req.end();
        });
        expect(status).toBe(400);
      },
    );
  });
});
