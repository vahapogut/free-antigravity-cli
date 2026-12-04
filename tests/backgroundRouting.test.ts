import * as fs from 'fs';
import * as path from 'path';
import {
  isBackgroundModelId,
  inferTierKey,
  resolveCustomModelByName,
  resolveBackgroundRequest,
  loadAgentModelMap,
  getAgentModelsPath,
  shouldAnswerQuotaLocally,
} from '../src/proxy/backgroundRouting';
import { CustomModel, generateModelPlaceholderId } from '../src/proxy/modelIdentity';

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

  test.each([
    'gemini-3-pro',
    'gemini-2.5-flash',
    'models/gemini-3-pro-preview',
    'custom-fast-model',
    generateModelPlaceholderId(fast),
  ])('never intercepts explicit selection %s', (id) => expect(isBackgroundModelId(id)).toBe(false));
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

  test('passes through when no custom models are configured', () => {
    const d = resolveBackgroundRequest({ rawModel: 'gemini-4-hydrogen-tiered-high', customModels: [] });
    expect(d.route).toBe('passthrough');
  });

  test('never intercepts an explicit native selection', () => {
    const d = resolveBackgroundRequest({ rawModel: 'gemini-3-pro', customModels: models, agentMap: null });
    expect(d.route).toBe('passthrough');
    expect(d.reason).toMatch(/explicit/);
  });

  test('routes an internal tiered id to the first custom model without a map', () => {
    const d = resolveBackgroundRequest({ rawModel: 'gemini-4-hydrogen-tiered-high', customModels: models, agentMap: null });
    expect(d.route).toBe('custom');
    expect(d.model).toEqual(fast);
    expect(d.reason).toMatch(/background model/);
  });

  test('routes a model-less request to the first custom model', () => {
    const d = resolveBackgroundRequest({ customModels: models, agentMap: null });
    expect(d.route).toBe('custom');
    expect(d.model).toEqual(fast);
  });

  test('agent-models.json exact key wins over everything', () => {
    const d = resolveBackgroundRequest({
      rawModel: 'gemini-4-hydrogen-tiered-high',
      systemText: '{"parts":[{"text":"my-research-agent"}]}',
      customModels: models,
      agentMap: { 'my-research-agent': 'Reasoning Model', 'gemini-4-hydrogen-tiered-high': 'Fast Model' },
    });
    expect(d.model).toEqual(fast);
  });

  test('agent name in the system instruction selects the model', () => {
    const d = resolveBackgroundRequest({
      rawModel: 'gemini-4-hydrogen-tiered-xhigh',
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
      customModels: models,
      agentMap: { pro: 'Reasoning Model', flash: 'Fast Model' },
    });
    expect(d.model).toEqual(reasoner);
  });

  test('"default" key applies to unmatched background requests', () => {
    const d = resolveBackgroundRequest({
      rawModel: 'something-tiered-medium',
      customModels: models,
      agentMap: { default: 'Reasoning Model' },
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

describe('shouldAnswerQuotaLocally', () => {
  test('relays healthy responses regardless of configuration', () => {
    expect(shouldAnswerQuotaLocally(200, true)).toBe(false);
    expect(shouldAnswerQuotaLocally(200, false)).toBe(false);
  });

  test('replaces failed responses only when custom models are configured', () => {
    expect(shouldAnswerQuotaLocally(429, true)).toBe(true);
    expect(shouldAnswerQuotaLocally(500, true)).toBe(true);
    expect(shouldAnswerQuotaLocally(undefined, true)).toBe(true);
    expect(shouldAnswerQuotaLocally(429, false)).toBe(false);
  });
});