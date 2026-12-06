import type { ServerResponse } from 'http';
import type { CustomModel } from '../proxy';
import { log } from '../logger';
import { applyContextReserve, type AgentPin } from './agentPins';
import { getProviderHeaders } from './registry';
import { getOllamaApiUrl } from './translators/ollama';
import { mapGeminiToOpenAI, mapOpenAIToGemini, mapTokenLimitedToGemini } from './translators/openai';
import { WORKER_IDLE_MS, inactivityClock, readWorkerCompletion } from './workerStream';

/** Preserve an explicit completions URL. Base URLs (including non-v1 provider bases)
 * take /chat/completions; bare origins use the OpenAI default /v1. */
function completionsURL(model: CustomModel): URL {
  const url = new URL(model.provider === 'ollama' ? getOllamaApiUrl(model.apiUrl) : model.apiUrl);
  const base = url.pathname.replace(/\/+$/, '');
  url.pathname = base.endsWith('/chat/completions') ? base : `${base || '/v1'}/chat/completions`;
  return url;
}

export function pinError(res: ServerResponse, status: number, message: string): void {
  // Only locally generated diagnostics reach this helper, never upstream bodies or keys.
  log.debug(`[Proxy] Worker routing failed (${status}): ${message}`);
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message } }));
}

export async function servePinnedWorker(
  res: ServerResponse, pin: AgentPin, model: CustomModel | undefined,
  input: Parameters<typeof mapGeminiToOpenAI>[0] & { toolConfig?: { functionCallingConfig?: { mode?: string } } }, stream: boolean,
): Promise<void> {
  if (!model || !model.externalModelName) return pinError(res, 502, 'Pinned custom model is unavailable.');
  if (!['openai', 'custom', 'openrouter', 'ollama'].includes(model.provider))
    return pinError(res, 502, 'Agent pins require an OpenAI-compatible chat model.');

  const controller = new AbortController();
  const cancel = () => controller.abort();
  res.once('close', cancel);
  // A turn is bounded by silence, not by duration: a slow model that keeps
  // producing is never cut off.
  let idle = false;
  const clock = inactivityClock(() => { idle = true; controller.abort(); }, WORKER_IDLE_MS);
  try {
    const toolsDisabled = input.toolConfig?.functionCallingConfig?.mode === 'NONE';
    const payload = mapGeminiToOpenAI(toolsDisabled ? { ...input, tools: undefined } : input, model.externalModelName, { nativeInputs: true });
    // The provider streams, so that silence can be told apart from slow work. AGY still
    // receives one model turn: a complete tool call and the final usage together,
    // including when its own request expects an SSE envelope.
    const reply = await fetch(completionsURL(model), {
      method: 'POST', headers: getProviderHeaders(model.provider, model.apiKey) as Record<string, string>,
      body: JSON.stringify({ ...payload, stream: true, stream_options: { include_usage: true } }), redirect: 'error', signal: controller.signal,
    });
    if (!reply.ok) {
      await reply.body?.cancel();
      return pinError(res, 502, `Pinned provider returned HTTP ${reply.status}.`);
    }
    const completion = await readWorkerCompletion(reply, clock.activity, controller.signal);
    if (completion?.model !== model.externalModelName || !completion.choices?.[0]?.message)
      return pinError(res, 502, 'Pinned provider did not return the configured model and a completion.');
    // A turn cut off by the token limit is mapped without any tool parser: what looks like a call
    // in it may be half-written, or merely an example the model was writing about.
    const response = completion.choices[0].finish_reason === 'length'
      ? mapTokenLimitedToGemini(completion)
      : mapOpenAIToGemini(completion, completion.model, { nativeToolNames: true });
    const candidate = response.candidates[0];
    if (toolsDisabled && candidate.content.parts.some(part => part.functionCall))
      return pinError(res, 502, 'Pinned provider attempted a tool call when tools were disabled.');
    if (candidate.finishReason === 'TOOL_CALL') candidate.finishReason = 'STOP';
    const usage = response.usageMetadata;
    if (usage && completion.usage && typeof completion.usage.completion_tokens === 'number') {
      const raw = usage.promptTokenCount;
      applyContextReserve(usage, pin.contextReserve);
      if (usage.promptTokenCount !== raw && !res.destroyed) {
        res.setHeader('X-Agy-Raw-Prompt-Tokens', raw);
        res.setHeader('X-Agy-Context-Reserve', pin.contextReserve);
      }
    }
    const data = JSON.stringify({ response: { ...response, modelVersion: completion.model }, traceId: '', metadata: {} });
    if (res.destroyed) return;
    res.writeHead(200, { 'Content-Type': stream ? 'text/event-stream' : 'application/json' });
    res.end(stream ? `data: ${data}\n\n` : data);
  } catch {
    // Only a locally generated diagnosis reaches the caller, never upstream text.
    pinError(res, 502, idle ? `Pinned model produced no output for ${WORKER_IDLE_MS / 1000} seconds.` : 'Pinned model request failed.');
  } finally {
    clock.stop();
    res.removeListener('close', cancel);
  }
}
