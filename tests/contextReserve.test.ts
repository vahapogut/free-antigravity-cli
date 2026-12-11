import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';

import {
  applyContextReserve,
  createStreamUsageTracker,
  extractResponseUsage,
} from '../src/proxy/contextReserve';
import {
  getAgentModelsPath,
  loadAgentModelMap,
  resolveBackgroundRequest,
} from '../src/proxy/backgroundRouting';
import { CustomModel } from '../src/proxy/modelIdentity';
import { startProxy, stopProxy } from '../src/proxy';
import { stopCleanupInterval } from '../src/proxy/shared';

const fast: CustomModel = {
  name: 'models/fast-model',
  displayName: 'Fast Model',
  description: '',
  provider: 'openai',
  apiKey: 'test-key',
  apiUrl: 'https://api.example.com/v1/chat/completions',
  externalModelName: 'fast-ext',
};

const reasoner: CustomModel = {
  name: 'models/reasoner-model',
  displayName: 'Reasoning Model',
  description: '',
  provider: 'anthropic',
  apiKey: 'test-key',
  apiUrl: 'https://api.example.com/v1/messages',
  externalModelName: 'reasoner-ext',
};

describe('applyContextReserve', () => {
  test('adds reserve to prompt and total token counts while keeping output unchanged', () => {
    const usage = { promptTokenCount: 288_000, candidatesTokenCount: 1_500, totalTokenCount: 289_500 };
    expect(applyContextReserve(usage, 112_000)).toBe(true);
    expect(usage).toEqual({
      promptTokenCount: 400_000,
      candidatesTokenCount: 1_500,
      totalTokenCount: 401_500,
    });
  });

  test('does nothing for zero or invalid reserves', () => {
    for (const reserve of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      const usage = { promptTokenCount: 1_000, candidatesTokenCount: 100, totalTokenCount: 1_100 };
      expect(applyContextReserve(usage, reserve)).toBe(false);
      expect(usage).toEqual({ promptTokenCount: 1_000, candidatesTokenCount: 100, totalTokenCount: 1_100 });
    }
  });

  test('leaves untrustworthy or zero-prompt usage untouched', () => {
    const cases = [
      { promptTokenCount: 0, candidatesTokenCount: 100, totalTokenCount: 100 },
      { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 90 },
      { promptTokenCount: 100, candidatesTokenCount: 200, totalTokenCount: 150 },
      { promptTokenCount: -5, candidatesTokenCount: 10, totalTokenCount: 10 },
      { promptTokenCount: 10.5, candidatesTokenCount: 10, totalTokenCount: 20.5 },
    ];
    for (const original of cases) {
      const usage = { ...original };
      expect(applyContextReserve(usage, 10_000)).toBe(false);
      expect(usage).toEqual(original);
    }
  });

  test('leaves all counters untouched when adding reserve would overflow safe integers', () => {
    const usage = {
      promptTokenCount: Number.MAX_SAFE_INTEGER - 5,
      candidatesTokenCount: 3,
      totalTokenCount: Number.MAX_SAFE_INTEGER - 2,
    };
    expect(applyContextReserve(usage, 10)).toBe(false);
    expect(usage).toEqual({
      promptTokenCount: Number.MAX_SAFE_INTEGER - 5,
      candidatesTokenCount: 3,
      totalTokenCount: Number.MAX_SAFE_INTEGER - 2,
    });
  });
});

describe('createStreamUsageTracker', () => {
  test('extracts usage from OpenAI trailing usage chunk and ignores null usage chunks', () => {
    const tracker = createStreamUsageTracker('openai');
    tracker.observe({ choices: [{ delta: { content: 'hi' } }], usage: null });
    tracker.observe({ choices: [], usage: { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280 } });
    expect(tracker.finalize()).toEqual({
      promptTokenCount: 1200,
      candidatesTokenCount: 80,
      totalTokenCount: 1280,
    });
  });

  test('derives OpenAI totalTokenCount when total_tokens is omitted', () => {
    const tracker = createStreamUsageTracker('openrouter');
    tracker.observe({ choices: [{ finish_reason: 'stop' }], usage: { prompt_tokens: 500, completion_tokens: 25 } });
    expect(tracker.finalize()).toEqual({
      promptTokenCount: 500,
      candidatesTokenCount: 25,
      totalTokenCount: 525,
    });
  });

  test('extracts Anthropic message_start (including cached prompt tokens) and message_delta output tokens', () => {
    const tracker = createStreamUsageTracker('anthropic');
    tracker.observe({
      type: 'message_start',
      message: {
        id: 'msg_1',
        usage: { input_tokens: 200, cache_creation_input_tokens: 1000, cache_read_input_tokens: 50000, output_tokens: 1 },
      },
    });
    tracker.observe({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } });
    tracker.observe({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 400 } });
    expect(tracker.finalize()).toEqual({
      promptTokenCount: 51200,
      candidatesTokenCount: 400,
      totalTokenCount: 51600,
    });
  });

  test('extracts Google AI Studio streaming usageMetadata', () => {
    const tracker = createStreamUsageTracker('google');
    tracker.observe({
      candidates: [{ content: { parts: [{ text: 'ok' }], role: 'model' }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 20, totalTokenCount: 320 },
    });
    expect(tracker.finalize()).toEqual({
      promptTokenCount: 300,
      candidatesTokenCount: 20,
      totalTokenCount: 320,
    });
  });

  test('returns null when no usage arrived in the stream', () => {
    const tracker = createStreamUsageTracker('openai');
    tracker.observe({ choices: [{ delta: { content: 'hi' } }] });
    expect(tracker.finalize()).toBeNull();
  });
});

describe('extractResponseUsage', () => {
  test('returns null when an OpenAI non-streaming reply omits usage', () => {
    const translated = {
      candidates: [{ content: { parts: [{ text: 'hi' }], role: 'model' }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 },
    };
    expect(extractResponseUsage('openai', { choices: [{ message: { content: 'hi' } }] }, translated)).toBeNull();
  });

  test('returns translated usageMetadata when an OpenAI non-streaming reply carries usage', () => {
    const translated = {
      candidates: [{ content: { parts: [{ text: 'hi' }], role: 'model' }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 20, totalTokenCount: 420 },
    };
    const usage = extractResponseUsage(
      'openai',
      { usage: { prompt_tokens: 400, completion_tokens: 20, total_tokens: 420 } },
      translated,
    );
    expect(usage).toBe(translated.usageMetadata);
  });

  test('derives OpenAI totalTokenCount on non-streaming replies when total_tokens is omitted', () => {
    const translated = {
      candidates: [{ content: { parts: [{ text: 'hi' }], role: 'model' }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 50, totalTokenCount: 0 },
    };
    const usage = extractResponseUsage(
      'openai',
      { usage: { prompt_tokens: 1000, completion_tokens: 50 } },
      translated,
    );
    expect(usage).toBe(translated.usageMetadata);
    expect(usage).toEqual({ promptTokenCount: 1000, candidatesTokenCount: 50, totalTokenCount: 1050 });
    expect(applyContextReserve(usage!, 112_000)).toBe(true);
    expect(usage).toEqual({ promptTokenCount: 113_000, candidatesTokenCount: 50, totalTokenCount: 113_050 });
  });

  test('includes Anthropic cached input tokens in non-streaming usage', () => {
    const translated = {
      candidates: [{ content: { parts: [{ text: 'hi' }], role: 'model' }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 30, totalTokenCount: 130 },
    };
    const usage = extractResponseUsage(
      'anthropic',
      { usage: { input_tokens: 100, cache_read_input_tokens: 90000, output_tokens: 30 } },
      translated,
    );
    expect(usage).toBe(translated.usageMetadata);
    expect(usage).toEqual({ promptTokenCount: 90100, candidatesTokenCount: 30, totalTokenCount: 90130 });
  });

  test('validates Google AI Studio passthrough usageMetadata and rejects missing or malformed counts', () => {
    const raw = {
      candidates: [{ content: { parts: [{ text: 'hi' }], role: 'model' }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 40, totalTokenCount: 540 },
    };
    const usage = extractResponseUsage('google', raw, raw);
    expect(usage).toBe(raw.usageMetadata);
    expect(applyContextReserve(usage!, 10_000)).toBe(true);
    expect(raw.usageMetadata).toEqual({ promptTokenCount: 10_500, candidatesTokenCount: 40, totalTokenCount: 10_540 });

    const missing = { candidates: [{ content: { parts: [{ text: 'hi' }], role: 'model' } }] };
    expect(extractResponseUsage('google', missing, missing)).toBeNull();

    const malformed = {
      candidates: [{ content: { parts: [{ text: 'hi' }], role: 'model' } }],
      usageMetadata: { promptTokenCount: -1, candidatesTokenCount: 10, totalTokenCount: 9 },
    };
    expect(extractResponseUsage('google', malformed, malformed)).toBeNull();
  });
});

describe('agent-models.json contextReserve entries', () => {
  const models = [fast, reasoner];
  const subLabels = { subagent_type: 'research', parent_cascade_id: 'root-cascade' };

  afterEach(() => {
    try {
      fs.rmSync(getAgentModelsPath(), { force: true });
    } catch {
      /* ignore */
    }
  });

  test('loadAgentModelMap loads object entries alongside plain strings and skips invalid entries', () => {
    fs.writeFileSync(
      getAgentModelsPath(),
      JSON.stringify({
        flash: 'Fast Model',
        research: { model: 'Reasoning Model', contextReserve: 112000 },
        plainObj: { model: 'Fast Model' },
        badNeg: { model: 'Fast Model', contextReserve: -1 },
        badFrac: { model: 'Fast Model', contextReserve: 1.5 },
        badStr: { model: 'Fast Model', contextReserve: '1000' },
        badNull: { model: 'Fast Model', contextReserve: null },
        badNoModel: { contextReserve: 1000 },
        badTypo: { model: 'Fast Model', context_reserve: 1000 },
        broken: 42,
      }),
    );
    expect(loadAgentModelMap()).toEqual({
      flash: 'Fast Model',
      research: { model: 'Reasoning Model', contextReserve: 112000 },
      plainObj: { model: 'Fast Model' },
    });
  });

  test('resolveBackgroundRequest returns contextReserve for matched object entries', () => {
    const d = resolveBackgroundRequest({
      rawModel: 'gemini-4-neon-medium',
      labels: subLabels,
      customModels: models,
      agentMap: { research: { model: 'Reasoning Model', contextReserve: 112000 } },
    });
    expect(d.route).toBe('custom');
    expect(d.model).toEqual(reasoner);
    expect(d.contextReserve).toBe(112000);
  });

  test('resolveBackgroundRequest omits contextReserve when zero, google, or unknown fallback', () => {
    const zero = resolveBackgroundRequest({
      rawModel: 'gemini-4-neon-medium',
      labels: subLabels,
      customModels: models,
      agentMap: { research: { model: 'Fast Model', contextReserve: 0 } },
    });
    expect(zero.route).toBe('custom');
    expect(zero.contextReserve).toBeUndefined();

    const google = resolveBackgroundRequest({
      rawModel: 'gemini-4-neon-medium',
      labels: subLabels,
      customModels: models,
      agentMap: { research: { model: 'google', contextReserve: 112000 } },
    });
    expect(google.route).toBe('google');
    expect(google.contextReserve).toBeUndefined();

    const fallback = resolveBackgroundRequest({
      rawModel: 'gemini-4-neon-medium',
      labels: subLabels,
      customModels: models,
      agentMap: { research: { model: 'Nonexistent Model', contextReserve: 112000 } },
    });
    expect(fallback.route).toBe('custom');
    expect(fallback.model).toEqual(fast);
    expect(fallback.contextReserve).toBeUndefined();
  });
});

describe('proxy contextReserve end-to-end', () => {
  const agentModelsPath = path.join(process.env.FREE_ANTIGRAVITY_HOME!, 'agent-models.json');
  const modelsPath = path.join(process.env.FREE_ANTIGRAVITY_HOME!, 'models.json');
  let upstreamServer: http.Server;
  let upstreamPort: number;
  let proxyPort: number;
  let receivedPayloads: Record<string, unknown>[] = [];
  let upstreamHandler: (req: http.IncomingMessage, body: Record<string, unknown>, res: http.ServerResponse) => void;

  const postProxy = (reqPath: string, payload: unknown) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const body = JSON.stringify(payload);
      const req = http.request(
        {
          host: '127.0.0.1',
          port: proxyPort,
          path: reqPath,
          method: 'POST',
          agent: false,
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => (text += chunk));
          res.on('end', () => resolve({ status: res.statusCode || 0, text }));
        },
      );
      req.on('error', reject);
      req.end(body);
    });

  const subTurn = (subagentType: string) => ({
    model: 'gemini-4-neon-medium',
    request: {
      contents: [{ role: 'user', parts: [{ text: 'review this' }] }],
      labels: { subagent_type: subagentType, parent_cascade_id: 'root-cascade' },
    },
  });

  const parseSSE = (text: string) =>
    text
      .split('\n\n')
      .map((block) => block.trim())
      .filter((block) => block.startsWith('data: '))
      .map((block) => JSON.parse(block.slice(6)));

  beforeAll(async () => {
    upstreamServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        receivedPayloads.push(body);
        upstreamHandler(req, body, res);
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    upstreamPort = (upstreamServer.address() as { port: number }).port;

    fs.writeFileSync(
      modelsPath,
      JSON.stringify({
        models: [
          {
            name: 'models/local-openai',
            displayName: 'Local OpenAI',
            provider: 'openai',
            apiKey: 'test-key',
            apiUrl: `http://127.0.0.1:${upstreamPort}/v1/chat/completions`,
            externalModelName: 'local-openai-ext',
            maxRetries: 2,
          },
          {
            name: 'models/local-anthropic',
            displayName: 'Local Anthropic',
            provider: 'anthropic',
            apiKey: 'test-key',
            apiUrl: `http://127.0.0.1:${upstreamPort}/v1/messages`,
            externalModelName: 'local-anthropic-ext',
            maxRetries: 0,
          },
        ],
      }),
    );

    proxyPort = await startProxy(0);
  });

  afterAll(async () => {
    fs.rmSync(agentModelsPath, { force: true });
    await stopProxy();
    stopCleanupInterval();
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
  });

  beforeEach(() => {
    receivedPayloads = [];
  });

  test('requests stream usage and emits reserved usageMetadata on streaming OpenAI turns', async () => {
    fs.writeFileSync(
      agentModelsPath,
      JSON.stringify({ reviewer: { model: 'Local OpenAI', contextReserve: 112000 } }),
    );
    upstreamHandler = (_req, _body, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: 'Looks good.' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'c1', choices: [], usage: { prompt_tokens: 288000, completion_tokens: 1500, total_tokens: 289500 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    };

    const reply = await postProxy('/v1internal:streamGenerateContent?alt=sse', subTurn('reviewer'));
    expect(reply.status).toBe(200);
    expect(receivedPayloads).toHaveLength(1);
    expect(receivedPayloads[0].stream).toBe(true);
    expect(receivedPayloads[0].stream_options).toEqual({ include_usage: true });

    const events = parseSSE(reply.text);
    const finalEvent = events[events.length - 1];
    expect(finalEvent.response.usageMetadata).toEqual({
      promptTokenCount: 400000,
      candidatesTokenCount: 1500,
      totalTokenCount: 401500,
    });
  });

  test('does not send stream_options or alter SSE output when contextReserve is absent', async () => {
    fs.writeFileSync(agentModelsPath, JSON.stringify({ reviewer: 'Local OpenAI' }));
    upstreamHandler = (_req, _body, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ id: 'c2', choices: [{ index: 0, delta: { content: 'Plain.' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'c2', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    };

    const reply = await postProxy('/v1internal:streamGenerateContent?alt=sse', subTurn('reviewer'));
    expect(reply.status).toBe(200);
    expect(receivedPayloads).toHaveLength(1);
    expect(receivedPayloads[0].stream_options).toBeUndefined();

    const events = parseSSE(reply.text);
    const finalEvent = events[events.length - 1];
    expect(finalEvent.response.usageMetadata).toBeUndefined();
  });

  test('preserves contextReserve across retries after a transient upstream 500', async () => {
    fs.writeFileSync(
      agentModelsPath,
      JSON.stringify({ reviewer: { model: 'Local OpenAI', contextReserve: 50000 } }),
    );
    let attempts = 0;
    upstreamHandler = (_req, _body, res) => {
      attempts += 1;
      if (attempts === 1) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'transient' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ id: 'c3', choices: [{ index: 0, delta: { content: 'Recovered.' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'c3', choices: [], usage: { prompt_tokens: 10000, completion_tokens: 100, total_tokens: 10100 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    };

    const reply = await postProxy('/v1internal:streamGenerateContent?alt=sse', subTurn('reviewer'));
    expect(reply.status).toBe(200);
    expect(attempts).toBe(2);
    expect(receivedPayloads[1].stream_options).toEqual({ include_usage: true });
    const events = parseSSE(reply.text);
    expect(events[events.length - 1].response.usageMetadata).toEqual({
      promptTokenCount: 60000,
      candidatesTokenCount: 100,
      totalTokenCount: 60100,
    });
  }, 15000);

  test('applies contextReserve on non-streaming OpenAI replies only when provider reported usage', async () => {
    fs.writeFileSync(
      agentModelsPath,
      JSON.stringify({ reviewer: { model: 'Local OpenAI', contextReserve: 112000 } }),
    );
    upstreamHandler = (_req, _body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20000, completion_tokens: 300, total_tokens: 20300 },
      }));
    };

    const withUsage = await postProxy('/v1internal:generateContent', subTurn('reviewer'));
    expect(withUsage.status).toBe(200);
    expect(JSON.parse(withUsage.text).response.usageMetadata).toEqual({
      promptTokenCount: 132000,
      candidatesTokenCount: 300,
      totalTokenCount: 132300,
    });

    upstreamHandler = (_req, _body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'No usage.' }, finish_reason: 'stop' }],
      }));
    };

    const withoutUsage = await postProxy('/v1internal:generateContent', subTurn('reviewer'));
    expect(withoutUsage.status).toBe(200);
    expect(JSON.parse(withoutUsage.text).response.usageMetadata).toEqual({
      promptTokenCount: 0,
      candidatesTokenCount: 0,
      totalTokenCount: 0,
    });
  });

  test('applies contextReserve on streaming Anthropic turns including cached input tokens', async () => {
    fs.writeFileSync(
      agentModelsPath,
      JSON.stringify({ reviewer: { model: 'Local Anthropic', contextReserve: 50000 } }),
    );
    upstreamHandler = (_req, _body, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({
        type: 'message_start',
        message: { id: 'm1', usage: { input_tokens: 200, cache_read_input_tokens: 100000, output_tokens: 1 } },
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Reviewed.' },
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 400 },
      })}\n\n`);
      res.end();
    };

    const reply = await postProxy('/v1internal:streamGenerateContent?alt=sse', subTurn('reviewer'));
    expect(reply.status).toBe(200);
    expect(receivedPayloads[0].stream_options).toBeUndefined();
    const events = parseSSE(reply.text);
    expect(events[events.length - 1].response.usageMetadata).toEqual({
      promptTokenCount: 150200,
      candidatesTokenCount: 400,
      totalTokenCount: 150600,
    });
  });
});
