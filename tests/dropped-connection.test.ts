/**
 * What agy gets when the connection to a provider breaks (#29).
 * Both ends are real sockets: a local server plays Google and the custom provider and drops its
 * connections on purpose. Only the upstream host is replaced, so nothing leaves this machine.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import type { AddressInfo } from 'net';

let mockUpstreamPort = 0;
let mockLastRequest: http.ClientRequest;
jest.mock('https', () => ({
  ...jest.requireActual('https'),
  request: (url: URL, options: http.RequestOptions, callback: (res: http.IncomingMessage) => void) => {
    mockLastRequest = jest
      .requireActual<typeof http>('http')
      .request({ ...options, host: '127.0.0.1', port: mockUpstreamPort, path: url.pathname + url.search }, callback);
    return mockLastRequest;
  },
}));

import { startProxy, stopProxy } from '../src/proxy';
import { stopCleanupInterval } from '../src/proxy/shared';

const STREAM = '/v1internal:streamGenerateContent?alt=sse';
const turn = (model: string) => ({ model, request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } });
const NATIVE = turn('gemini-3-pro');
const CUSTOM = turn('models/custom');
const IMPATIENT = turn('models/impatient');

const openAiChunk = (text: string) => `data: {"choices":[{"index":0,"delta":{"content":"${text}"}}]}\n\n`;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How the fake provider answers its n-th request (from 1) in the current test. */
let answer: (res: http.ServerResponse, attempt: number) => void;
let attempts = 0;
let upstream: http.Server;
let port = 0;
/** Everything the proxy reported in the current test. */
let reported: string[] = [];

/** Sends the start of an answer. The pause lets the proxy read it before anything else happens. */
async function begin(res: http.ServerResponse, contentType: string, part: string): Promise<void> {
  res.writeHead(200, { 'content-type': contentType });
  res.write(part);
  await pause(50);
}

interface Outcome {
  status: number;
  text: string;
  end: 'complete' | 'cut off' | 'still open';
}

/** Sends one request the way agy does and says how its answer ended. */
function ask(target: string, body?: unknown, limitMs = 4000): Promise<Outcome> {
  return new Promise((resolve) => {
    let status = 0;
    let text = '';
    const finish = (end: Outcome['end']) => {
      clearTimeout(timer);
      resolve({ status, text, end });
      req.destroy();
    };
    const timer = setTimeout(() => finish('still open'), limitMs);
    const req = http.request(
      { host: '127.0.0.1', port, path: target, method: body ? 'POST' : 'GET', agent: false, headers: { 'Content-Type': 'application/json' } },
      (res) => {
        status = res.statusCode || 0;
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => finish('complete'));
        res.on('error', () => finish('cut off'));
      },
    );
    req.on('error', () => finish('cut off'));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

const proxyIsUp = async () => (await ask('/health')).status === 200;

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    req.resume();
    attempts += 1;
    answer(res, attempts);
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  mockUpstreamPort = (upstream.address() as AddressInfo).port;
  const custom = {
    name: 'models/custom',
    displayName: 'Custom Model',
    provider: 'openai',
    apiKey: 'none',
    apiUrl: 'https://provider.test/v1/chat/completions',
    externalModelName: 'custom',
  };
  fs.writeFileSync(
    path.join(process.env.FREE_ANTIGRAVITY_HOME!, 'models.json'),
    JSON.stringify({
      models: [
        custom,
        { ...custom, name: 'models/impatient', displayName: 'Impatient Model', externalModelName: 'impatient', timeout: 150, maxRetries: 1 },
      ],
    }),
  );
  port = await startProxy(0);
});

afterAll(async () => {
  upstream.closeAllConnections();
  await new Promise((resolve) => upstream.close(resolve));
  await stopProxy();
  stopCleanupInterval();
});

beforeEach(() => {
  attempts = 0;
  reported = [];
  const report = (...args: unknown[]) => void reported.push(args.map(String).join(' '));
  jest.spyOn(console, 'error').mockImplementation(report);
  jest.spyOn(console, 'warn').mockImplementation(report);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe.each([
  ['reset', (res: http.ServerResponse) => void res.socket!.resetAndDestroy()],
  ['closed', (res: http.ServerResponse) => void res.socket!.end()],
])('when the provider connection is %s in the middle of an answer', (_name, drop) => {
  test('a Google answer ends as broken and the proxy keeps running', async () => {
    answer = async (res) => {
      await begin(res, 'text/event-stream', 'data: {"part":1}\n\n');
      drop(res);
    };

    expect(await ask(STREAM, NATIVE)).toEqual({ status: 200, text: 'data: {"part":1}\n\n', end: 'cut off' });
    expect(await proxyIsUp()).toBe(true);
    expect(reported).toHaveLength(1);
  });

  test('a custom model that already sent part of its answer is not asked again', async () => {
    answer = async (res, attempt) => {
      await begin(res, 'text/event-stream', openAiChunk(`attempt ${attempt}`));
      if (attempt === 1) drop(res);
      else res.end('data: [DONE]\n\n');
    };

    const outcome = await ask(STREAM, CUSTOM);
    expect(outcome.end).toBe('cut off');
    expect(outcome.text).toContain('attempt 1');
    // The first retry would start after one second.
    await pause(1200);
    expect(attempts).toBe(1);
    expect(await proxyIsUp()).toBe(true);
  });

  test('a custom model answer that agy has not seen yet is asked for again', async () => {
    answer = async (res, attempt) => {
      const body = `{"choices":[{"message":{"role":"assistant","content":"attempt ${attempt}"},"finish_reason":"stop"}]}`;
      await begin(res, 'application/json', body.slice(0, 30));
      if (attempt === 1) drop(res);
      else res.end(body.slice(30));
    };

    const outcome = await ask('/v1internal:generateContent', CUSTOM);
    expect(outcome).toMatchObject({ status: 200, end: 'complete' });
    expect(outcome.text).toContain('attempt 2');
    expect(attempts).toBe(2);
    expect(await proxyIsUp()).toBe(true);
  });

  test('agy still gets the custom models when the model list breaks off', async () => {
    answer = async (res) => {
      await begin(res, 'application/json', '{"models":{"gemini-3-pro":');
      drop(res);
    };

    const outcome = await ask('/v1internal:fetchAvailableModels', {});
    expect(outcome).toMatchObject({ status: 200, end: 'complete' });
    expect(outcome.text).toContain('Custom Model');
  });

  test('the Gemini API model list is answered with an error', async () => {
    answer = async (res) => {
      await begin(res, 'application/json', '{"models":[');
      drop(res);
    };

    expect(await ask('/v1beta/models')).toMatchObject({ status: 502, end: 'complete' });
  });
});

test('a custom model that does not answer in time is asked once per attempt', async () => {
  answer = () => undefined;

  // One retry is configured for this model, so two requests in all.
  expect(await ask(STREAM, IMPATIENT)).toMatchObject({ status: 504, end: 'complete' });
  expect(attempts).toBe(2);
});

// A provider can refuse a large request before it has read all of it, and hang up. Node then reports
// an error although the answer is complete. That takes a full send buffer, so the test reports it.
test.each([
  ['Google', NATIVE],
  ['a custom model', CUSTOM],
])('a complete answer from %s is final even if its request fails afterwards', async (_name, body) => {
  const refusal = '{"error":{"message":"too large"}}';
  answer = (res) => {
    res.writeHead(413, { 'content-type': 'application/json' });
    res.end(refusal);
  };

  expect(await ask('/v1internal:generateContent', body)).toEqual({ status: 413, text: refusal, end: 'complete' });
  mockLastRequest.emit('error', new Error('write ECONNRESET'));
  // The first retry would start after one second.
  await pause(1200);
  expect(attempts).toBe(1);
  expect(reported).toEqual([]);
});

test('an answer that is retried anyway is not retried twice when its request fails as well', async () => {
  answer = async (res, attempt) => {
    if (attempt > 1) return void res.end(`{"choices":[{"message":{"role":"assistant","content":"attempt ${attempt}"}}]}`);
    const request = mockLastRequest;
    res.writeHead(503).end('{}');
    await pause(100);
    request.emit('error', new Error('write ECONNRESET'));
  };

  const outcome = await ask('/v1internal:generateContent', CUSTOM);
  expect(outcome).toMatchObject({ status: 200, end: 'complete' });
  await pause(200);
  expect(attempts).toBe(2);
});

// Otherwise every answer stopped with Esc could count as a proxy problem.
test.each([
  ['Google', NATIVE],
  ['a custom model', CUSTOM],
])('an answer from %s that agy cancelled is not reported', async (_name, body) => {
  let drop = () => {};
  answer = (res) => {
    void begin(res, 'text/event-stream', openAiChunk('part'));
    drop = () => void res.socket!.resetAndDestroy();
  };

  await new Promise<void>((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: STREAM, method: 'POST', agent: false }, (res) => {
      res.once('data', () => {
        res.on('error', () => undefined);
        req.destroy();
        resolve();
      });
    });
    req.end(JSON.stringify(body));
  });
  await pause(100);
  drop();
  await pause(100);

  expect(reported).toEqual([]);
  expect(await proxyIsUp()).toBe(true);
});
