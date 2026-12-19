import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { CustomModel, toSlug } from '../src/proxy/modelIdentity';
import { validateCustomModel } from '../src/schemaValidator';
import { startProxy, stopProxy } from '../src/proxy';
import { stopCleanupInterval } from '../src/proxy/shared';

describe('reasoningEffort model identity & validation', () => {
  const base: CustomModel = {
    name: 'models/example-opus',
    displayName: 'Example Opus',
    description: '',
    provider: 'openai',
    apiKey: 'test-key',
    apiUrl: 'https://api.example.com/v1/chat/completions',
    externalModelName: 'org/claude-opus-5-5',
  };

  test('toSlug is unchanged when reasoningEffort is omitted', () => {
    expect(toSlug(base)).toBe('custom-org-claude-opus-5-5');
  });

  test('toSlug appends sanitized reasoningEffort so low/medium/high entries have distinct slugs', () => {
    expect(toSlug({ ...base, reasoningEffort: 'low' })).toBe('custom-org-claude-opus-5-5-low');
    expect(toSlug({ ...base, reasoningEffort: 'medium' })).toBe('custom-org-claude-opus-5-5-medium');
    expect(toSlug({ ...base, reasoningEffort: 'high' })).toBe('custom-org-claude-opus-5-5-high');
  });

  test('validateCustomModel accepts valid reasoningEffort and rejects empty or non-string values', () => {
    expect(validateCustomModel({ ...base, reasoningEffort: 'high' }).valid).toBe(true);
    expect(validateCustomModel({ ...base, reasoningEffort: '' }).valid).toBe(false);
    expect(validateCustomModel({ ...base, reasoningEffort: '   ' }).valid).toBe(false);
    expect(validateCustomModel({ ...base, reasoningEffort: 123 }).valid).toBe(false);
  });

  test('validateCustomModel accepts positive integer maxOutputTokens and rejects invalid values', () => {
    expect(validateCustomModel({ ...base, maxOutputTokens: 32768 }).valid).toBe(true);
    expect(validateCustomModel({ ...base, maxOutputTokens: 0 }).valid).toBe(false);
    expect(validateCustomModel({ ...base, maxOutputTokens: -100 }).valid).toBe(false);
    expect(validateCustomModel({ ...base, maxOutputTokens: 16.5 }).valid).toBe(false);
    expect(validateCustomModel({ ...base, maxOutputTokens: '32768' }).valid).toBe(false);
  });
});

describe('proxy reasoningEffort request translation', () => {
  const modelsPath = path.join(process.env.FREE_ANTIGRAVITY_HOME!, 'models.json');
  let upstreamServer: http.Server;
  let upstreamPort: number;
  let proxyPort: number;
  let receivedPayloads: Record<string, unknown>[] = [];

  const postProxy = (model: string) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const body = JSON.stringify({
        model,
        request: {
          contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
          generationConfig: { temperature: 0.4, maxOutputTokens: 4096 },
        },
      });
      const req = http.request(
        {
          host: '127.0.0.1',
          port: proxyPort,
          path: '/v1internal:generateContent',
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

  beforeAll(async () => {
    upstreamServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        receivedPayloads.push(JSON.parse(raw) as Record<string, unknown>);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          }),
        );
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    upstreamPort = (upstreamServer.address() as { port: number }).port;

    const apiUrl = `http://127.0.0.1:${upstreamPort}/v1/chat/completions`;
    fs.writeFileSync(
      modelsPath,
      JSON.stringify({
        models: [
          {
            name: 'models/test-base',
            displayName: 'Test Base',
            description: '',
            provider: 'openai',
            apiKey: 'test-key',
            apiUrl,
            externalModelName: 'org/test-model',
          },
          {
            name: 'models/test-high',
            displayName: 'Test High',
            description: '',
            provider: 'openai',
            apiKey: 'test-key',
            apiUrl,
            externalModelName: 'org/test-model',
            reasoningEffort: 'high',
          },
          {
            name: 'models/test-none',
            displayName: 'Test None',
            description: '',
            provider: 'openai',
            apiKey: 'test-key',
            apiUrl,
            externalModelName: 'org/test-model',
            reasoningEffort: 'none',
          },
          {
            name: 'models/test-max-output',
            displayName: 'Test Max Output',
            description: '',
            provider: 'openai',
            apiKey: 'test-key',
            apiUrl,
            externalModelName: 'org/test-model-limit',
            reasoningEffort: 'high',
            maxOutputTokens: 32768,
          },
          {
            name: 'models/test-o3-max-output',
            displayName: 'Test O3 Max Output',
            description: '',
            provider: 'openai',
            apiKey: 'test-key',
            apiUrl,
            externalModelName: 'openai/o3',
            maxOutputTokens: 24576,
          },
        ],
      }),
    );

    proxyPort = await startProxy(0);
  });

  beforeEach(() => {
    receivedPayloads = [];
  });

  afterAll(async () => {
    await stopProxy();
    stopCleanupInterval();
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    try {
      fs.rmSync(modelsPath, { force: true });
    } catch {
      /* ignore */
    }
  });

  test('sends reasoning_effort and removes temperature without altering max_tokens when maxOutputTokens is unset', async () => {
    const res = await postProxy('custom-org-test-model-high');
    expect(res.status).toBe(200);
    expect(receivedPayloads).toHaveLength(1);
    expect(receivedPayloads[0].reasoning_effort).toBe('high');
    expect(receivedPayloads[0].temperature).toBeUndefined();
    expect(receivedPayloads[0].max_tokens).toBe(4096);
  });

  test('applies maxOutputTokens override only when explicitly configured on the model entry', async () => {
    const res = await postProxy('custom-org-test-model-limit-high');
    expect(res.status).toBe(200);
    expect(receivedPayloads).toHaveLength(1);
    expect(receivedPayloads[0].reasoning_effort).toBe('high');
    expect(receivedPayloads[0].temperature).toBeUndefined();
    expect(receivedPayloads[0].max_tokens).toBe(32768);
  });

  test('applies maxOutputTokens to max_completion_tokens for completion-token models even without reasoningEffort', async () => {
    const res = await postProxy('custom-openai-o3');
    expect(res.status).toBe(200);
    expect(receivedPayloads).toHaveLength(1);
    expect(receivedPayloads[0].reasoning_effort).toBeUndefined();
    expect(receivedPayloads[0].max_completion_tokens).toBe(24576);
    expect(receivedPayloads[0].max_tokens).toBeUndefined();
  });

  test('keeps temperature and max_tokens intact when reasoningEffort is "none"', async () => {
    const res = await postProxy('custom-org-test-model-none');
    expect(res.status).toBe(200);
    expect(receivedPayloads).toHaveLength(1);
    expect(receivedPayloads[0].reasoning_effort).toBe('none');
    expect(receivedPayloads[0].temperature).toBe(0.4);
    expect(receivedPayloads[0].max_tokens).toBe(4096);
  });

  test('leaves requests untouched when reasoningEffort is omitted', async () => {
    const res = await postProxy('custom-org-test-model');
    expect(res.status).toBe(200);
    expect(receivedPayloads).toHaveLength(1);
    expect(receivedPayloads[0].reasoning_effort).toBeUndefined();
    expect(receivedPayloads[0].temperature).toBe(0.4);
    expect(receivedPayloads[0].max_tokens).toBe(4096);
  });
});
