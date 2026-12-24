import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { constants as bufferConstants } from 'buffer';

// proxyToGoogle streams the upstream body via pipe(); the fixture answers it.
jest.mock('https', () => {
  const originalHttps = jest.requireActual('https');
  return {
    ...originalHttps,
    request: jest.fn((_url: any, _options: any, callback?: any) => {
      const mockResponse = {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        on: () => {},
        pipe: (dest: http.ServerResponse) => {
          dest.end('{"source":"fixture-google"}');
        },
      };
      if (callback) setImmediate(() => callback(mockResponse));
      return { on: () => {}, write: () => {}, end: () => {}, setTimeout: () => {}, destroy: () => {} };
    }),
  };
});

import { MAX_BODY_SIZE, startProxy, stopProxy } from '../src/proxy';
import { stopCleanupInterval } from '../src/proxy/shared';

const TARGET = '/v1internal:streamGenerateContent?alt=sse';

// A valid model request of an exact byte length.
const sizedRequest = (bytes: number) => {
  const head = '{"model":"inherit","request":{"contents":[{"role":"user","parts":[{"text":"';
  const tail = '"}]}]}}';
  return head + 'x'.repeat(bytes - head.length - tail.length) + tail;
};

const post = (targetPort: number, body: string) =>
  new Promise<{ status?: number; contentType?: string; text: string; error?: string }>((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: targetPort,
        path: TARGET,
        method: 'POST',
        agent: false,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode, contentType: res.headers['content-type'], text }));
      },
    );
    req.on('error', (err) => resolve({ error: (err as NodeJS.ErrnoException).code, text: '' }));
    req.end(body);
  });

// A long conversation with screenshots outgrows 10 MiB while still fitting the
// model's context. The proxy must forward it, not drop it.
describe('proxy body limit', () => {
  beforeAll(() => {
    fs.writeFileSync(path.join(process.env.FREE_ANTIGRAVITY_HOME!, 'models.json'), JSON.stringify({ models: [] }));
  });

  describe('with the default limit', () => {
    let port: number;

    beforeAll(async () => {
      port = await startProxy(0);
    });

    afterAll(async () => {
      await stopProxy();
      stopCleanupInterval();
    });

    test('forwards a model request over 10 MiB instead of dropping the connection', async () => {
      const outcome = await post(port, sizedRequest(11 * 1024 * 1024));
      expect(outcome.error).toBeUndefined();
      expect(outcome.status).toBe(200);
      expect(outcome.text).toContain('fixture-google');
    }, 30000);

    // An upload arrives as many chunks. The request's own listeners keep the array they landed
    // in until the response ends, so a long turn would hold a second copy of the whole upload.
    test('releases the original upload chunks once the body is assembled', async () => {
      const body = sizedRequest(700 * 1024);
      // The proxy assembles the upload with Buffer.concat: hold on to the array it passes.
      const assemble = Buffer.concat;
      let upload: Buffer[] | undefined, chunks = 0;
      const spy = jest.spyOn(Buffer, 'concat').mockImplementation(((list: readonly Uint8Array[], totalLength?: number) => {
        if (Array.isArray(list) && list.reduce((total, chunk) => total + chunk.length, 0) === Buffer.byteLength(body)) {
          upload = list as Buffer[];
          chunks = list.length;
        }
        return totalLength === undefined ? assemble.call(Buffer, list) : assemble.call(Buffer, list, totalLength);
      }) as typeof Buffer.concat);
      try {
        const outcome = await post(port, body);
        expect(outcome.status).toBe(200);
        expect(outcome.text).toContain('fixture-google');
        expect(chunks).toBeGreaterThan(1);
        expect(upload).toHaveLength(0);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('with a small injected limit', () => {
    const LIMIT = 64 * 1024;
    let port: number;

    beforeAll(async () => {
      port = await startProxy(0, LIMIT);
    });

    afterAll(async () => {
      await stopProxy();
      stopCleanupInterval();
    });

    test('answers a request over the limit with a readable 413 instead of dropping the connection', async () => {
      const outcome = await post(port, sizedRequest(LIMIT + 1));
      expect(outcome.error).toBeUndefined();
      expect(outcome.status).toBe(413);
      expect(outcome.contentType).toContain('application/json');
      expect(JSON.parse(outcome.text).error).toMatchObject({ code: 413, status: 'RESOURCE_EXHAUSTED' });
      expect(JSON.parse(outcome.text).error.message).toContain('64 KiB');
      expect(JSON.parse(outcome.text).error.message).toContain('65 KiB');
    });

    test('still forwards a request exactly at the limit', async () => {
      const outcome = await post(port, sizedRequest(LIMIT));
      expect(outcome.error).toBeUndefined();
      expect(outcome.status).toBe(200);
      expect(outcome.text).toContain('fixture-google');
    });
  });

  test('defaults to 480 MiB, below the ceiling where a body can no longer be read as text', () => {
    expect(MAX_BODY_SIZE).toBe(480 * 1024 * 1024);
    expect(MAX_BODY_SIZE).toBeLessThan(bufferConstants.MAX_STRING_LENGTH);
  });
});
