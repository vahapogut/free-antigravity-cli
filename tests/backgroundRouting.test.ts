import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import {
  isBackgroundModelId,
  detectSubagent,
  inferTierKey,
  parseGoogleTarget,
  resolveCustomModelByName,
  resolveBackgroundRequest,
  loadAgentModelMap,
  getAgentModelsPath,
} from '../src/proxy/backgroundRouting';
import { CustomModel, generateModelPlaceholderId, toSlug } from '../src/proxy/modelIdentity';
import { rewriteGoogleRequestModel, startProxy, stopProxy } from '../src/proxy';
import { stopCleanupInterval } from '../src/proxy/shared';

// tests/setup-env.ts points FREE_ANTIGRAVITY_HOME at a fresh temp dir per file.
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

describe('isBackgroundModelId', () => {
  test.each(['gemini-4-hydrogen-tiered-high', 'gemini-4-hydrogen-tiered-xhigh', 'GEMINI-TIERED-LOW'])(
    'recognises internal tiered id %s',
    (id) => expect(isBackgroundModelId(id)).toBe(true),
  );

  test.each(['flash', 'pro', 'flash_lite', 'inherit', 'default'])('recognises tier alias %s', (alias) =>
    expect(isBackgroundModelId(alias)).toBe(true),
  );

  test('treats a missing model as background', () => {
    expect(isBackgroundModelId(undefined)).toBe(true);
    expect(isBackgroundModelId('')).toBe(true);
    expect(isBackgroundModelId('   ')).toBe(true);
  });

  // Generation codenames (agy 1.5.x) are shared with the user's selected native
  // model, so they are NOT background on the model id alone — the request's
  // subagent labels decide. They must never be flagged here.
  test.each([
    'gemini-4-neon-medium',
    'gemini-4-neon-high',
    'gemini-3-pro',
    'gemini-3-pro-preview',
    'gemini-2.5-flash',
    'gemini-3-flash-lite',
    'models/gemini-3-pro-preview',
    'custom-fast-model',
    generateModelPlaceholderId(fast),
  ])('does not treat %s as a background model id', (id) => expect(isBackgroundModelId(id)).toBe(false));
});

describe('detectSubagent', () => {
  test('a subagent turn carries subagent_type and a parent_cascade_id', () => {
    const d = detectSubagent({ subagent_type: 'research', parent_cascade_id: 'abc-123' });
    expect(d).toEqual({ isSubagent: true, subagentType: 'research' });
  });

  test('a parent_cascade_id alone marks a subagent', () => {
    const d = detectSubagent({ parent_cascade_id: 'abc-123' });
    expect(d).toEqual({ isSubagent: true, subagentType: null });
  });

  test('main-session labels (no subagent_type/parent) are not a subagent', () => {
    expect(detectSubagent({ model_enum: 'MODEL_PLACEHOLDER_M533', last_step_index: '1' })).toEqual({
      isSubagent: false,
      subagentType: null,
    });
  });

  test('null/absent labels are not a subagent', () => {
    expect(detectSubagent(null).isSubagent).toBe(false);
    expect(detectSubagent({}).isSubagent).toBe(false);
  });
});

describe('inferTierKey', () => {
  test.each([
    ['gemini-4-hydrogen-tiered-xhigh', 'pro'],
    ['gemini-4-hydrogen-tiered-high', 'pro'],
    ['some-flash-lite-id', 'flash_lite'],
    ['hydrogen-flash', 'flash'],
  ])('%s -> %s', (id, tier) => expect(inferTierKey(id)).toBe(tier));

  test('returns null for unrelated ids', () => {
    expect(inferTierKey('gpt-4o')).toBeNull();
  });
});

describe('resolveCustomModelByName', () => {
  const models = [fast, reasoner];
  test.each([
    ['Fast Model', fast],
    ['custom-fast-ext', fast], // the slug derived from externalModelName
    ['fast-ext', fast],
    [generateModelPlaceholderId(fast), fast],
    [`models/${generateModelPlaceholderId(reasoner)}`, reasoner],
  ])('resolves %s', (reference, expected) => {
    expect(resolveCustomModelByName(models, reference)).toEqual(expected);
  });

  test('returns null for unknown references', () => {
    expect(resolveCustomModelByName(models, 'nope')).toBeNull();
    expect(resolveCustomModelByName(models, '')).toBeNull();
  });
});

describe('resolveBackgroundRequest', () => {
  const models = [fast, reasoner];
  // The labels a subagent turn carries; the main session's turns lack them.
  const subLabels = { subagent_type: 'research', parent_cascade_id: 'root-cascade' };
  const mainLabels = { model_enum: 'MODEL_PLACEHOLDER_M533', last_step_index: '1' };

  test('passes through when no custom models are configured', () => {
    const d = resolveBackgroundRequest({ rawModel: 'gemini-4-hydrogen-tiered-high', customModels: [] });
    expect(d.route).toBe('passthrough');
  });

  test('never intercepts an explicit native selection', () => {
    const d = resolveBackgroundRequest({ rawModel: 'gemini-3-pro', labels: mainLabels, customModels: models, agentMap: {} });
    expect(d.route).toBe('passthrough');
    expect(d.reason).toMatch(/explicit/);
  });

  // THE key safety case: on agy 1.5.x the main session and its subagents share
  // a codename model id. A main turn (no subagent labels) must NOT be routed,
  // even when "default" points at a custom model — otherwise the main chat
  // would silently move to the custom model.
  test('does NOT intercept the main session sharing a codename with its subagents', () => {
    const d = resolveBackgroundRequest({
      rawModel: 'gemini-4-neon-medium',
      labels: mainLabels,
      customModels: models,
      agentMap: { default: 'Fast Model' },
    });
    expect(d.route).toBe('passthrough');
    expect(d.reason).toMatch(/explicit/);
  });

  test('routes a subagent turn (shared codename + subagent labels) via default', () => {
    const d = resolveBackgroundRequest({
      rawModel: 'gemini-4-neon-medium',
      labels: subLabels,
      customModels: models,
      agentMap: { default: 'Fast Model' },
    });
    expect(d.route).toBe('custom');
    expect(d.model).toEqual(fast);
    expect(d.reason).toMatch(/default/);
  });

  test('agent-models.json can key a subagent by its subagent_type', () => {
    const d = resolveBackgroundRequest({
      rawModel: 'gemini-4-neon-medium',
      labels: subLabels,
      customModels: models,
      agentMap: { research: 'Reasoning Model', default: 'Fast Model' },
    });
    expect(d.model).toEqual(reasoner);
    expect(d.reason).toMatch(/"research"/);
  });

  test('with an opted-in map, an unmatched subagent still routes to the first custom model', () => {
    const d = resolveBackgroundRequest({
      rawModel: 'gemini-4-neon-medium',
      labels: subLabels,
      customModels: models,
      agentMap: {},
    });
    expect(d.route).toBe('custom');
    expect(d.model).toEqual(fast);
    expect(d.reason).toMatch(/subagent/);
  });

  test('routes an internal tiered id to the first custom model even without labels', () => {
    const d = resolveBackgroundRequest({
      rawModel: 'gemini-4-hydrogen-tiered-high',
      labels: mainLabels,
      customModels: models,
      agentMap: { default: 'Fast Model' },
    });
    expect(d.route).toBe('custom');
    expect(d.model).toEqual(fast);
  });

  test('routes a model-less request to the first custom model', () => {
    const d = resolveBackgroundRequest({ customModels: models, agentMap: {} });
    expect(d.route).toBe('custom');
    expect(d.model).toEqual(fast);
  });

  test('agent-models.json exact key wins over everything', () => {
    const d = resolveBackgroundRequest({
      rawModel: 'gemini-4-hydrogen-tiered-high',
      labels: subLabels,
      systemText: '{"parts":[{"text":"my-research-agent"}]}',
      customModels: models,
      agentMap: { 'my-research-agent': 'Reasoning Model', 'gemini-4-hydrogen-tiered-high': 'Fast Model' },
    });
    expect(d.model).toEqual(fast);
  });

  test('agent name in the system instruction selects the model', () => {
    const d = resolveBackgroundRequest({
      rawModel: 'gemini-4-hydrogen-tiered-xhigh',
      labels: subLabels,
      systemText: '{"parts":[{"text":"You are my-coding-agent, work carefully."}]}',
      customModels: models,
      agentMap: { 'my-coding-agent': 'Reasoning Model' },
    });
    expect(d.route).toBe('custom');
    expect(d.model).toEqual(reasoner);
  });

  test('inferred tier key applies when no more specific key matches', () => {
    const d = resolveBackgroundRequest({
      rawModel: 'gemini-4-hydrogen-tiered-xhigh',
      labels: subLabels,
      customModels: models,
      agentMap: { pro: 'Reasoning Model', flash: 'Fast Model' },
    });
    expect(d.model).toEqual(reasoner);
  });

  test('"google" value sends the key upstream instead of intercepting', () => {
    const d = resolveBackgroundRequest({
      rawModel: 'flash',
      customModels: models,
      agentMap: { flash: 'google' },
    });
    expect(d.route).toBe('google');
    expect(d.googleModel).toBeUndefined();
  });

  test('"google:<model_id>" and "native:<model_id>" target a specific upstream Google model', () => {
    expect(parseGoogleTarget('google')).toEqual({ isGoogle: true });
    expect(parseGoogleTarget('native')).toEqual({ isGoogle: true });
    expect(parseGoogleTarget('google:gemini-3.8-flash-medium')).toEqual({
      isGoogle: true,
      googleModel: 'gemini-3.8-flash-medium',
    });
    expect(parseGoogleTarget('NATIVE: gemini-4-neon-medium ')).toEqual({
      isGoogle: true,
      googleModel: 'gemini-4-neon-medium',
    });
    expect(parseGoogleTarget('google:')).toEqual({ isGoogle: false });
    expect(parseGoogleTarget('Fast Model')).toEqual({ isGoogle: false });

    const d = resolveBackgroundRequest({
      rawModel: 'gemini-4-neon-medium',
      labels: subLabels,
      customModels: models,
      agentMap: { research: 'google:gemini-3.8-flash-medium' },
    });
    expect(d.route).toBe('google');
    expect(d.googleModel).toBe('gemini-3.8-flash-medium');
  });

  test('rewriteGoogleRequestModel replaces only the top-level model field', () => {
    const original = {
      model: 'custom-org-opus-high',
      request: {
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        labels: { subagent_type: 'research', parent_cascade_id: 'root' },
      },
    };
    const buf = rewriteGoogleRequestModel(original, 'gemini-3.8-flash-medium');
    const parsed = JSON.parse(buf.toString('utf-8')) as typeof original;
    expect(parsed.model).toBe('gemini-3.8-flash-medium');
    expect(parsed.request).toEqual(original.request);
    expect(original.model).toBe('custom-org-opus-high');
  });

  test('a mapping to an unknown model falls back to the default with a reason', () => {
    const d = resolveBackgroundRequest({
      rawModel: 'flash',
      customModels: models,
      agentMap: { flash: 'Nonexistent Model' },
    });
    expect(d.route).toBe('custom');
    expect(d.model).toEqual(fast);
    expect(d.reason).toMatch(/resolved to no configured model/);
  });
});

describe('loadAgentModelMap', () => {
  afterEach(() => {
    try {
      fs.rmSync(getAgentModelsPath(), { force: true });
    } catch {
      /* ignore */
    }
  });

  test('returns null when the file is absent', () => {
    expect(loadAgentModelMap()).toBeNull();
  });

  test('loads string values from a JSON object', () => {
    fs.writeFileSync(getAgentModelsPath(), JSON.stringify({ flash: 'Fast Model', broken: 42 }));
    expect(loadAgentModelMap()).toEqual({ flash: 'Fast Model' });
  });

  test('ignores a non-object document', () => {
    fs.writeFileSync(getAgentModelsPath(), JSON.stringify(['flash']));
    expect(loadAgentModelMap()).toBeNull();
  });
});

describe('proxy subagent routing when main session uses a custom model', () => {
  const agentModelsPath = path.join(process.env.FREE_ANTIGRAVITY_HOME!, 'agent-models.json');
  const modelsPath = path.join(process.env.FREE_ANTIGRAVITY_HOME!, 'models.json');
  let upstreamServer: http.Server;
  let upstreamPort: number;
  let proxyPort: number;
  let receivedModels: string[] = [];

  const postProxy = (payload: unknown) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const body = JSON.stringify(payload);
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
        const body = JSON.parse(raw) as { model?: string };
        receivedModels.push(body.model || '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: `from:${body.model}` }, finish_reason: 'stop' }],
          }),
        );
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    upstreamPort = (upstreamServer.address() as { port: number }).port;

    // List a distinct fallback model first so tests catch accidental customModels[0] hijacking
    // when the user's selected main model (models/main-heavy) is not first in models.json.
    fs.writeFileSync(
      modelsPath,
      JSON.stringify({
        models: [
          {
            name: 'models/fallback-first',
            displayName: 'Fallback First',
            description: '',
            provider: 'openai',
            apiKey: 'test-key',
            apiUrl: `http://127.0.0.1:${upstreamPort}/v1/chat/completions`,
            externalModelName: 'fallback-ext',
          },
          {
            name: 'models/main-heavy',
            displayName: 'Main Heavy',
            description: '',
            provider: 'openai',
            apiKey: 'test-key',
            apiUrl: `http://127.0.0.1:${upstreamPort}/v1/chat/completions`,
            externalModelName: 'heavy-ext',
          },
          {
            name: 'models/sub-fast',
            displayName: 'Sub Fast',
            description: '',
            provider: 'openai',
            apiKey: 'test-key',
            apiUrl: `http://127.0.0.1:${upstreamPort}/v1/chat/completions`,
            externalModelName: 'fast-ext',
          },
        ],
      }),
    );

    proxyPort = await startProxy(0);
  });

  beforeEach(() => {
    receivedModels = [];
    try {
      fs.rmSync(agentModelsPath, { force: true });
    } catch {
      /* ignore */
    }
  });

  afterAll(async () => {
    await stopProxy();
    stopCleanupInterval();
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    try {
      fs.rmSync(agentModelsPath, { force: true });
      fs.rmSync(modelsPath, { force: true });
    } catch {
      /* ignore */
    }
  });

  test('routes a subagent inheriting a custom main model according to agent-models.json', async () => {
    fs.writeFileSync(agentModelsPath, JSON.stringify({ tester: 'models/sub-fast', default: 'models/sub-fast' }));
    const mainSlug = toSlug({ name: 'models/main-heavy', displayName: 'Main Heavy', description: '', provider: 'openai', apiKey: '', apiUrl: '', externalModelName: 'heavy-ext' });

    const res = await postProxy({
      model: mainSlug,
      request: {
        contents: [{ role: 'user', parts: [{ text: 'run lint' }] }],
        labels: { subagent_type: 'tester', parent_cascade_id: 'root-cascade' },
      },
    });

    expect(res.status).toBe(200);
    expect(receivedModels).toEqual(['fast-ext']);
  });

  test('keeps main-session turns on the selected custom model even when agent-models.json is present', async () => {
    fs.writeFileSync(agentModelsPath, JSON.stringify({ tester: 'models/sub-fast', default: 'models/sub-fast' }));
    const mainSlug = toSlug({ name: 'models/main-heavy', displayName: 'Main Heavy', description: '', provider: 'openai', apiKey: '', apiUrl: '', externalModelName: 'heavy-ext' });

    const res = await postProxy({
      model: mainSlug,
      request: {
        contents: [{ role: 'user', parts: [{ text: 'hello main' }] }],
        labels: { cascade_id: 'root-cascade' },
      },
    });

    expect(res.status).toBe(200);
    expect(receivedModels).toEqual(['heavy-ext']);
  });

  test('preserves inherited custom model for subagents when agent-models.json is absent', async () => {
    const mainSlug = toSlug({ name: 'models/main-heavy', displayName: 'Main Heavy', description: '', provider: 'openai', apiKey: '', apiUrl: '', externalModelName: 'heavy-ext' });

    const res = await postProxy({
      model: mainSlug,
      request: {
        contents: [{ role: 'user', parts: [{ text: 'run lint' }] }],
        labels: { subagent_type: 'tester', parent_cascade_id: 'root-cascade' },
      },
    });

    expect(res.status).toBe(200);
    expect(receivedModels).toEqual(['heavy-ext']);
  });

  test('keeps unmapped subagents on the selected custom model instead of falling back to models.json[0]', async () => {
    // Only "research" is mapped and there is no "default" key.
    fs.writeFileSync(agentModelsPath, JSON.stringify({ research: 'models/sub-fast' }));
    const mainSlug = toSlug({ name: 'models/main-heavy', displayName: 'Main Heavy', description: '', provider: 'openai', apiKey: '', apiUrl: '', externalModelName: 'heavy-ext' });

    const res = await postProxy({
      model: mainSlug,
      request: {
        contents: [{ role: 'user', parts: [{ text: 'run lint' }] }],
        labels: { subagent_type: 'tester', parent_cascade_id: 'root-cascade' },
      },
    });

    expect(res.status).toBe(200);
    expect(receivedModels).toEqual(['heavy-ext']);
  });

  test('keeps subagents on the selected custom model when mapped to plain "google" or default "google"', async () => {
    const mainSlug = toSlug({ name: 'models/main-heavy', displayName: 'Main Heavy', description: '', provider: 'openai', apiKey: '', apiUrl: '', externalModelName: 'heavy-ext' });

    // Explicit plain "google" on the subagent type
    fs.writeFileSync(agentModelsPath, JSON.stringify({ tester: 'google' }));
    const resExplicit = await postProxy({
      model: mainSlug,
      request: {
        contents: [{ role: 'user', parts: [{ text: 'run lint' }] }],
        labels: { subagent_type: 'tester', parent_cascade_id: 'root-cascade' },
      },
    });
    expect(resExplicit.status).toBe(200);
    expect(receivedModels).toEqual(['heavy-ext']);

    // Plain "google" via "default"
    receivedModels = [];
    fs.writeFileSync(agentModelsPath, JSON.stringify({ default: 'google' }));
    const resDefault = await postProxy({
      model: mainSlug,
      request: {
        contents: [{ role: 'user', parts: [{ text: 'run lint' }] }],
        labels: { subagent_type: 'tester', parent_cascade_id: 'root-cascade' },
      },
    });
    expect(resDefault.status).toBe(200);
    expect(receivedModels).toEqual(['heavy-ext']);
  });

  test('marks matched=true on explicit entries and matched=false on unmapped fallback', () => {
    const explicit = resolveBackgroundRequest({
      rawModel: 'custom-heavy-ext',
      labels: { subagent_type: 'research', parent_cascade_id: 'root-cascade' },
      customModels: [fast, reasoner],
      agentMap: { research: 'Reasoning Model' },
    });
    expect(explicit.matched).toBe(true);
    expect(explicit.model?.name).toBe('models/reasoner-model');

    const unmapped = resolveBackgroundRequest({
      rawModel: 'custom-heavy-ext',
      labels: { subagent_type: 'tester', parent_cascade_id: 'root-cascade' },
      customModels: [fast, reasoner],
      agentMap: { research: 'Reasoning Model' },
    });
    expect(unmapped.matched).toBe(false);
    expect(unmapped.model?.name).toBe('models/fast-model');
  });
});
