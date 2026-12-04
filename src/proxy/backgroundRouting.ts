/**
 * Background/subagent request routing (issue #14, part 2).
 *
 * agy spawns subagents and auxiliary turns that do not carry a user-selectable
 * model: they reach the proxy with internal tier identifiers
 * ("gemini-4-hydrogen-tiered-high"), bare tier names ("flash", "pro",
 * "flash_lite", "inherit"), or no model at all. Forwarded to Google, such a
 * request burns Gemini quota and fails with 429 RESOURCE_EXHAUSTED even when
 * every visible selection is a custom model.
 *
 * These helpers recognise those background requests and resolve them against
 * the configured custom models. Explicit native selections — any other model
 * identifier, e.g. "gemini-3-pro" — are never intercepted, so native Gemini
 * keeps working alongside custom models.
 *
 * An optional agent-models.json in the config directory refines the mapping:
 * keys may be tier names ("flash", "pro", "flash_lite"), internal identifiers
 * ("gemini-4-hydrogen-tiered-high"), "default", or an agent name that appears
 * in the request's system instruction; values name a configured custom model
 * (by displayName, name, slug, external model name, or placeholder id) or
 * "google"/"native" to send that key upstream instead of intercepting it.
 */

import * as fs from 'fs';
import * as path from 'path';
import { log } from '../logger';
import { getConfigDir } from '../paths';
import { CustomModel, generateModelPlaceholderId, toSlug } from './modelIdentity';

export interface BackgroundRoutingDecision {
  route: 'custom' | 'google' | 'passthrough';
  model?: CustomModel;
  reason: string;
}

/** Keys of agent-models.json that steer interception off to Google. */
const GOOGLE_VALUES = new Set(['google', 'native']);

/** Tier aliases accepted by agy agent frontmatter and used for background turns. */
const TIER_KEYS = ['flash_lite', 'flash', 'pro'];

/** Names that steer agent-models.json matching but must not be treated as raw model ids. */
const NON_MODEL_KEYS = new Set([...TIER_KEYS, 'inherit', 'default']);

export function getAgentModelsPath(): string {
  return path.join(getConfigDir(), 'agent-models.json');
}

/** Loads agent-models.json; returns null when absent or unreadable. */
export function loadAgentModelMap(): Record<string, string> | null {
  try {
    const file = getAgentModelsPath();
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      log.warn('[Proxy] agent-models.json must be a JSON object; ignoring it.');
      return null;
    }
    const map: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') map[key] = value;
    }
    return map;
  } catch (err) {
    log.warn(`[Proxy] Could not read agent-models.json: ${(err as Error).message}`);
    return null;
  }
}

/**
 * True for model identifiers agy uses for background/subagent turns that can
 * never appear in the user-facing model selector: internal tiered ids, bare
 * tier aliases, or a missing model. Everything else is an explicit selection.
 */
export function isBackgroundModelId(modelName: string | undefined): boolean {
  if (!modelName || !modelName.trim()) return true;
  const n = modelName.trim().toLowerCase();
  if (NON_MODEL_KEYS.has(n)) return true;
  if (/tiered/.test(n)) return true;
  return false;
}

/** Maps an internal/tiered id onto the tier an agent-models.json would key it under. */
export function inferTierKey(rawModel: string): string | null {
  const n = rawModel.toLowerCase();
  if (n.includes('flash-lite') || n.includes('flash_lite')) return 'flash_lite';
  if (n.includes('flash')) return 'flash';
  if (n.includes('pro') || n.includes('xhigh') || n.includes('high')) return 'pro';
  return null;
}

/** Finds a configured custom model by any identity its config or the CLI might use. */
export function resolveCustomModelByName(customModels: CustomModel[], reference: string): CustomModel | null {
  const ref = reference.trim().toLowerCase();
  if (!ref) return null;
  return (
    customModels.find((m) => {
      const placeholder = generateModelPlaceholderId(m);
      return (
        m.name.toLowerCase() === ref ||
        m.displayName.toLowerCase() === ref ||
        m.externalModelName.toLowerCase() === ref ||
        toSlug(m) === ref ||
        placeholder.toLowerCase() === ref ||
        `models/${placeholder}`.toLowerCase() === ref
      );
    }) || null
  );
}

export interface ResolveBackgroundOptions {
  rawModel?: string;
  /** Serialized systemInstruction text, searched for agent names. */
  systemText?: string;
  customModels: CustomModel[];
  /** Injected for tests; defaults to loading agent-models.json. */
  agentMap?: Record<string, string> | null;
}

/**
 * Decides where an unmapped /v1internal generation request goes. Only called
 * after the request failed to match a custom model directly and only when at
 * least one custom model is configured.
 */
export function resolveBackgroundRequest(opts: ResolveBackgroundOptions): BackgroundRoutingDecision {
  const { rawModel, customModels } = opts;
  const systemText = opts.systemText || '';
  const agentMap = opts.agentMap === undefined ? loadAgentModelMap() : opts.agentMap;

  if (customModels.length === 0) {
    return { route: 'passthrough', reason: 'no custom models configured' };
  }
  if (!isBackgroundModelId(rawModel)) {
    return { route: 'passthrough', reason: `"${rawModel}" is an explicit model selection` };
  }

  const defaultModel = customModels[0];
  const applyValue = (key: string, value: string): BackgroundRoutingDecision => {
    if (GOOGLE_VALUES.has(value.trim().toLowerCase())) {
      return { route: 'google', reason: `agent-models.json maps "${key}" to ${value}` };
    }
    const mapped = resolveCustomModelByName(customModels, value);
    if (mapped) return { route: 'custom', model: mapped, reason: `agent-models.json maps "${key}" to ${mapped.displayName}` };
    log.warn(`[Proxy] agent-models.json maps "${key}" to unknown model "${value}"; using ${defaultModel.displayName}.`);
    return { route: 'custom', model: defaultModel, reason: `mapping "${key}" -> "${value}" resolved to no configured model` };
  };

  if (agentMap) {
    const entries = Object.entries(agentMap);
    // 1. Exact key: the raw model identifier itself.
    if (rawModel && rawModel.trim()) {
      const direct = entries.find(([k]) => k.toLowerCase() === rawModel!.trim().toLowerCase());
      if (direct) return applyValue(direct[0], direct[1]);
    }
    // 2. Agent name mentioned in the system instruction (skip tier/default keys).
    const agentHit = entries.find(
      ([k]) => !NON_MODEL_KEYS.has(k.toLowerCase()) && systemText && systemText.toLowerCase().includes(k.toLowerCase()),
    );
    if (agentHit) return applyValue(agentHit[0], agentHit[1]);
    // 3. Inferred tier of an internal id, then an explicit "default" key.
    const tier = rawModel ? inferTierKey(rawModel) : null;
    if (tier) {
      const tierHit = entries.find(([k]) => k.toLowerCase() === tier);
      if (tierHit) return applyValue(tierHit[0], tierHit[1]);
    }
    const fallback = entries.find(([k]) => k.toLowerCase() === 'default');
    if (fallback) return applyValue(fallback[0], fallback[1]);
  }

  // No mapping: background turns go to the first configured custom model.
  return {
    route: 'custom',
    model: defaultModel,
    reason: rawModel && rawModel.trim() ? `background model "${rawModel}" has no mapping` : 'request carries no model',
  };
}

/**
 * Whether a failed retrieveUserQuotaSummary response should be replaced by a
 * local "full quota" answer. Only when the user runs custom models: their
 * generations never touch Google quota, and a refused auxiliary call would
 * otherwise abort concurrent runs client-side. A healthy Google response is
 * always relayed untouched.
 */
export function shouldAnswerQuotaLocally(statusCode: number | undefined, hasCustomModels: boolean): boolean {
  return hasCustomModels && (statusCode === undefined || statusCode >= 300);
}