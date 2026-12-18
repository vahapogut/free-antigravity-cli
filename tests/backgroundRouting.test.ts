import * as fs from 'fs';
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
import { rewriteGoogleRequestModel } from '../src/proxy';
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
