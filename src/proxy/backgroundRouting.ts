/**
 * Background/subagent request routing (issue #14, part 2).
 *
 * agy spawns subagents and auxiliary turns that the user did not select a
 * model for. Forwarded to Google, such a request burns Gemini quota and fails
 * with 429 RESOURCE_EXHAUSTED even when every visible selection is a custom
 * model.
 *
 * On agy 1.5.x a subagent turn carries the *same* model id as the main
 * session (e.g. "gemini-4-neon-medium", the user's selected native model), so
 * the model id alone cannot tell a subagent turn from a main-session turn —
 * routing on it would hijack the main chat. The reliable signal is the
 * request's `labels`: a subagent turn carries `subagent_type` and a
 * `parent_cascade_id`, which the main session's turns never do. On older agy
 * the background turns instead arrived with internal tier identifiers
 * ("*-tiered-*"), bare tier names ("flash", "pro", "flash_lite", "inherit"),
 * or no model at all; those model ids remain recognised as background.
 *
 * These helpers recognise background requests and resolve them against the
 * configured custom models. Main-session turns and explicit native selections
 * (any model id without subagent labels) are never intercepted, so native
 * Gemini keeps working alongside custom models.
 *
 * The routing is opt-in: it is only active when an agent-models.json exists
 * in the config directory. Merely saving a custom model changes nothing. Keys
 * may be a subagent type ("research"), a tier name ("flash", "pro",
 * "flash_lite"), an internal identifier, "default", or an agent name that
 * appears in the request's system instruction; values name a configured custom
 * model (by displayName, name, slug, external model name, or placeholder id)
 * or "google"/"native" to send that key upstream instead of intercepting it.
 */

import * as fs from 'fs';
import * as path from 'path';
import { log } from '../logger';
import { getConfigDir } from '../paths';
import { CustomModel, generateModelPlaceholderId, toSlug } from './modelIdentity';
import { isSafeCount } from './contextReserve';

export interface AgentModelObjectEntry {
  model: string;
  contextReserve?: number;
}

export type AgentModelEntry = string | AgentModelObjectEntry;

export interface BackgroundRoutingDecision {
  route: 'custom' | 'google' | 'passthrough';
  model?: CustomModel;
  /** Specific upstream Google model id when agent-models.json uses "google:<model_id>" or "native:<model_id>". */
  googleModel?: string;
  contextReserve?: number;
  /** True when an explicit key in agent-models.json matched (false on the unmapped customModels[0] fallback). */
  matched?: boolean;
  reason: string;
}

/** The subset of a request's `labels` object that steers background routing. */
export interface RequestLabels {
  subagent_type?: string;
  parent_cascade_id?: string;
  [key: string]: unknown;
}

/** Keys of agent-models.json that steer interception off to Google. */
const GOOGLE_VALUES = new Set(['google', 'native']);

/** Parses "google" / "native" (passthrough) or "google:<model_id>" / "native:<model_id>" (targeted upstream model). */
export function parseGoogleTarget(target: string): { isGoogle: boolean; googleModel?: string } {
  const trimmed = target.trim();
  const lower = trimmed.toLowerCase();
  if (GOOGLE_VALUES.has(lower)) {
    return { isGoogle: true };
  }
  const match = /^(?:google|native):(.+)$/i.exec(trimmed);
  if (match) {
    const modelId = match[1].trim();
    if (modelId) {
      return { isGoogle: true, googleModel: modelId };
    }
  }
  return { isGoogle: false };
}

/** Tier aliases accepted by agy agent frontmatter and used for background turns. */
const TIER_KEYS = ['flash_lite', 'flash', 'pro'];

/** Names that steer agent-models.json matching but must not be treated as raw model ids. */
const NON_MODEL_KEYS = new Set([...TIER_KEYS, 'inherit', 'default']);

export function getAgentModelsPath(): string {
  return path.join(getConfigDir(), 'agent-models.json');
}

function parseAgentModelEntry(key: string, value: unknown): AgentModelEntry | null {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  for (const field of Object.keys(obj)) {
    if (field !== 'model' && field !== 'contextReserve') {
      log.warn(`[Proxy] agent-models.json entry "${key}" has unexpected field "${field}"; dropping the entry.`);
      return null;
    }
  }
  if (typeof obj.model !== 'string' || !obj.model.trim()) {
    log.warn(`[Proxy] agent-models.json entry "${key}" must have a non-empty string "model"; dropping the entry.`);
    return null;
  }
  if (obj.contextReserve !== undefined) {
    if (!isSafeCount(obj.contextReserve)) {
      log.warn(`[Proxy] agent-models.json entry "${key}" has invalid contextReserve; dropping the entry.`);
      return null;
    }
    return { model: obj.model, contextReserve: obj.contextReserve };
  }
  return { model: obj.model };
}

/** Loads agent-models.json; returns null when absent or unreadable. */
export function loadAgentModelMap(): Record<string, AgentModelEntry> | null {
  try {
    const file = getAgentModelsPath();
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      log.warn('[Proxy] agent-models.json must be a JSON object; ignoring it.');
      return null;
    }
    const map: Record<string, AgentModelEntry> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const entry = parseAgentModelEntry(key, value);
      if (entry !== null) map[key] = entry;
    }
    return map;
  } catch (err) {
    log.warn(`[Proxy] Could not read agent-models.json: ${(err as Error).message}`);
    return null;
  }
}

/**
 * True for model identifiers that are only ever background/auxiliary turns and
 * never a user-facing selection: bare tier aliases, internal tiered ids, or a
 * missing model. Generation codenames (e.g. "gemini-4-neon-medium") are NOT
 * listed here — the same id is used by a user's selected native model, so they
 * are classified by the request's subagent labels instead.
 */
export function isBackgroundModelId(modelName: string | undefined): boolean {
  if (!modelName || !modelName.trim()) return true;
  const n = modelName.trim().toLowerCase();
  if (NON_MODEL_KEYS.has(n)) return true;
  if (/tiered/.test(n)) return true;
  return false;
}

/**
 * Reads a request's `labels` to decide whether it is a subagent/background
 * turn. A subagent turn carries a `subagent_type` and a `parent_cascade_id`;
 * the main session's turns carry neither. Returns the (lower-cased) subagent
 * type when present, for use as an agent-models.json key.
 */
export function detectSubagent(
  labels: RequestLabels | null | undefined,
): { isSubagent: boolean; subagentType: string | null } {
  if (!labels || typeof labels !== 'object') return { isSubagent: false, subagentType: null };
  const st = labels.subagent_type;
  const parent = labels.parent_cascade_id;
  const subagentType = typeof st === 'string' && st.trim() ? st.trim().toLowerCase() : null;
  const hasParent = typeof parent === 'string' && !!parent.trim();
  return { isSubagent: !!subagentType || hasParent, subagentType };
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
  /** The request's `labels` object; subagent turns carry subagent_type/parent_cascade_id. */
  labels?: RequestLabels | null;
  customModels: CustomModel[];
  /** Injected for tests; defaults to loading agent-models.json. */
  agentMap?: Record<string, AgentModelEntry> | null;
}

/**
 * Decides where an unmapped /v1internal generation request goes. Only called
 * after the request failed to match a custom model directly, only when at
 * least one custom model is configured, and only when agent-models.json
 * exists (the opt-in switch). A request is treated as background when it
 * carries subagent labels or a background model id; everything else
 * (main-session turns, explicit native selections) is passed through untouched.
 */
export function resolveBackgroundRequest(opts: ResolveBackgroundOptions): BackgroundRoutingDecision {
  const { rawModel, customModels } = opts;
  const systemText = opts.systemText || '';
  const agentMap = opts.agentMap === undefined ? loadAgentModelMap() : opts.agentMap;

  if (customModels.length === 0) {
    return { route: 'passthrough', reason: 'no custom models configured' };
  }

  const { isSubagent, subagentType } = detectSubagent(opts.labels);
  if (!isSubagent && !isBackgroundModelId(rawModel)) {
    return { route: 'passthrough', reason: `"${rawModel}" is an explicit model selection` };
  }

  const defaultModel = customModels[0];
  const applyValue = (key: string, entry: AgentModelEntry): BackgroundRoutingDecision => {
    const target = typeof entry === 'string' ? entry : entry.model;
    let reserve = 0;
    if (typeof entry !== 'string' && entry.contextReserve !== undefined) {
      if (isSafeCount(entry.contextReserve)) {
        reserve = entry.contextReserve;
      } else {
        log.warn(`[Proxy] agent-models.json entry "${key}" has invalid contextReserve; ignoring the reserve.`);
      }
    }
    const googleTarget = parseGoogleTarget(target);
    if (googleTarget.isGoogle) {
      if (reserve > 0) {
        log.warn(`[Proxy] agent-models.json entry "${key}" sets contextReserve on "${target}"; ignoring reserve on Google passthrough.`);
      }
      return {
        route: 'google',
        matched: true,
        ...(googleTarget.googleModel ? { googleModel: googleTarget.googleModel } : {}),
        reason: `agent-models.json maps "${key}" to ${target}`,
      };
    }
    const mapped = resolveCustomModelByName(customModels, target);
    if (mapped) {
      return {
        route: 'custom',
        model: mapped,
        matched: true,
        ...(reserve > 0 ? { contextReserve: reserve } : {}),
        reason: `agent-models.json maps "${key}" to ${mapped.displayName}`,
      };
    }
    log.warn(`[Proxy] agent-models.json maps "${key}" to unknown model "${target}"; using ${defaultModel.displayName}.`);
    return { route: 'custom', model: defaultModel, matched: true, reason: `mapping "${key}" -> "${target}" resolved to no configured model` };
  };

  if (agentMap) {
    const entries = Object.entries(agentMap);
    // 1. Exact key: the raw model identifier itself.
    if (rawModel && rawModel.trim()) {
      const direct = entries.find(([k]) => k.toLowerCase() === rawModel!.trim().toLowerCase());
      if (direct) return applyValue(direct[0], direct[1]);
    }
    // 2. Subagent type from the request labels (e.g. "research").
    if (subagentType) {
      const subHit = entries.find(([k]) => k.toLowerCase() === subagentType);
      if (subHit) return applyValue(subHit[0], subHit[1]);
    }
    // 3. Agent name mentioned in the system instruction (skip tier/default keys).
    const agentHit = entries.find(
      ([k]) => !NON_MODEL_KEYS.has(k.toLowerCase()) && systemText && systemText.toLowerCase().includes(k.toLowerCase()),
    );
    if (agentHit) return applyValue(agentHit[0], agentHit[1]);
    // 4. Inferred tier of an internal id, then an explicit "default" key.
    const tier = rawModel ? inferTierKey(rawModel) : null;
    if (tier) {
      const tierHit = entries.find(([k]) => k.toLowerCase() === tier);
      if (tierHit) return applyValue(tierHit[0], tierHit[1]);
    }
    const fallback = entries.find(([k]) => k.toLowerCase() === 'default');
    if (fallback) return applyValue(fallback[0], fallback[1]);
  }

  // No matching key: background turns go to the first configured custom model.
  return {
    route: 'custom',
    model: defaultModel,
    matched: false,
    reason: isSubagent ? 'subagent request has no mapping' : 'request carries no model',
  };
}
