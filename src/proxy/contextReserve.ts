/**
 * Optional checkpoint headroom (`contextReserve`) for agent-models.json.
 *
 * Moves a configured reserve into reported prompt and total token counts so
 * agy's automatic compaction targets headroom before the backend's hard window,
 * without adding model input or changing provider billing.
 */

import { getProviderFormat } from './registry';

export interface TokenUsage {
  promptTokenCount: number;
  candidatesTokenCount: number;
  totalTokenCount: number;
}

export interface StreamUsageTracker {
  observe(chunk: unknown): void;
  finalize(): TokenUsage | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isSafeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function safeAdd(...values: number[]): number | null {
  let sum = 0;
  for (const v of values) {
    if (!isSafeCount(v)) return null;
    sum += v;
    if (!Number.isSafeInteger(sum)) return null;
  }
  return sum;
}

/**
 * Adds `reserve` to promptTokenCount and totalTokenCount while leaving
 * candidatesTokenCount unchanged. Leaves all counters untouched if `reserve`
 * is zero/invalid, any provider counter is missing or inconsistent, or adding
 * `reserve` would leave the safe integer range.
 */
export function applyContextReserve(usage: TokenUsage, reserve: number): boolean {
  if (!isSafeCount(reserve) || reserve === 0) return false;
  if (!usage) return false;
  const { promptTokenCount, totalTokenCount, candidatesTokenCount } = usage;
  if (!isSafeCount(promptTokenCount) || !isSafeCount(totalTokenCount) || !isSafeCount(candidatesTokenCount)) {
    return false;
  }
  if (!promptTokenCount || totalTokenCount < promptTokenCount || totalTokenCount < candidatesTokenCount) {
    return false;
  }
  const prompt = promptTokenCount + reserve;
  const total = totalTokenCount + reserve;
  if (!Number.isSafeInteger(prompt) || !Number.isSafeInteger(total)) return false;
  usage.promptTokenCount = prompt;
  usage.totalTokenCount = total;
  return true;
}

function normalizeOpenAIUsage(usage: unknown): TokenUsage | null {
  if (!isPlainObject(usage)) return null;
  if (!isSafeCount(usage.prompt_tokens) || !isSafeCount(usage.completion_tokens)) return null;
  const total = isSafeCount(usage.total_tokens)
    ? usage.total_tokens
    : safeAdd(usage.prompt_tokens, usage.completion_tokens);
  if (total === null) return null;
  return {
    promptTokenCount: usage.prompt_tokens,
    candidatesTokenCount: usage.completion_tokens,
    totalTokenCount: total,
  };
}

function parseAnthropicPromptTokens(usage: Record<string, unknown>): number | null {
  if (!isSafeCount(usage.input_tokens)) return null;
  const cacheCreate = usage.cache_creation_input_tokens === undefined ? 0 : usage.cache_creation_input_tokens;
  const cacheRead = usage.cache_read_input_tokens === undefined ? 0 : usage.cache_read_input_tokens;
  if (!isSafeCount(cacheCreate) || !isSafeCount(cacheRead)) return null;
  return safeAdd(usage.input_tokens, cacheCreate, cacheRead);
}

/**
 * Tracks token usage across SSE chunks for a single custom-model stream.
 * Returns normalized Gemini `TokenUsage` once the stream ends, or `null` if
 * the upstream never reported trustworthy counts.
 */
export function createStreamUsageTracker(provider: string): StreamUsageTracker {
  const format = getProviderFormat(provider);
  let latest: TokenUsage | null = null;
  let anthropicPrompt: number | null = null;
  let anthropicOutput: number | null = null;

  return {
    observe(chunk: unknown): void {
      if (!isPlainObject(chunk)) return;

      if (format === 'openai') {
        const normalized = normalizeOpenAIUsage(chunk.usage);
        if (normalized) latest = normalized;
        return;
      }

      if (format === 'anthropic') {
        if (chunk.type === 'message_start' && isPlainObject(chunk.message) && isPlainObject(chunk.message.usage)) {
          const prompt = parseAnthropicPromptTokens(chunk.message.usage);
          if (prompt !== null) anthropicPrompt = prompt;
          if (isSafeCount(chunk.message.usage.output_tokens)) {
            anthropicOutput = chunk.message.usage.output_tokens;
          }
        } else if (chunk.type === 'message_delta' && isPlainObject(chunk.usage)) {
          if (isSafeCount(chunk.usage.output_tokens)) {
            anthropicOutput = chunk.usage.output_tokens;
          }
        }
        return;
      }

      if (format === 'google') {
        const u = chunk.usageMetadata;
        if (!isPlainObject(u)) return;
        if (
          !isSafeCount(u.promptTokenCount) ||
          !isSafeCount(u.candidatesTokenCount) ||
          !isSafeCount(u.totalTokenCount)
        ) {
          return;
        }
        latest = {
          promptTokenCount: u.promptTokenCount,
          candidatesTokenCount: u.candidatesTokenCount,
          totalTokenCount: u.totalTokenCount,
        };
      }
    },

    finalize(): TokenUsage | null {
      if (format === 'anthropic') {
        if (anthropicPrompt === null || anthropicOutput === null) return null;
        const total = safeAdd(anthropicPrompt, anthropicOutput);
        if (total === null) return null;
        return {
          promptTokenCount: anthropicPrompt,
          candidatesTokenCount: anthropicOutput,
          totalTokenCount: total,
        };
      }
      return latest;
    },
  };
}

/**
 * Validates that a non-streaming upstream response actually carried provider
 * usage counts (so zero-filled translator defaults are never inflated) and
 * returns the mutable `usageMetadata` object from `translated`.
 */
export function extractResponseUsage(
  provider: string,
  rawResponse: unknown,
  translated: unknown,
): TokenUsage | null {
  if (!isPlainObject(rawResponse) || !isPlainObject(translated) || !isPlainObject(translated.usageMetadata)) {
    return null;
  }
  const format = getProviderFormat(provider);
  const usageMetadata = translated.usageMetadata as unknown as TokenUsage;

  if (format === 'openai') {
    const normalized = normalizeOpenAIUsage(rawResponse.usage);
    if (!normalized) return null;
    Object.assign(usageMetadata, normalized);
    return usageMetadata;
  }

  if (format === 'anthropic') {
    const u = rawResponse.usage;
    if (!isPlainObject(u) || !isSafeCount(u.output_tokens)) return null;
    const prompt = parseAnthropicPromptTokens(u);
    if (prompt === null) return null;
    const total = safeAdd(prompt, u.output_tokens);
    if (total === null) return null;
    usageMetadata.promptTokenCount = prompt;
    usageMetadata.candidatesTokenCount = u.output_tokens;
    usageMetadata.totalTokenCount = total;
    return usageMetadata;
  }

  if (
    !isSafeCount(usageMetadata.promptTokenCount) ||
    !isSafeCount(usageMetadata.candidatesTokenCount) ||
    !isSafeCount(usageMetadata.totalTokenCount)
  ) {
    return null;
  }
  return usageMetadata;
}
