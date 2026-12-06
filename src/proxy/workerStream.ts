// A pinned worker turn is read as an OpenAI-compatible event stream, so that
// its clock measures silence rather than total duration: a slow model that
// keeps producing is never cut off.

export const WORKER_IDLE_MS = 300_000;

export function inactivityClock(onIdle: () => void, idleMs: number): { activity: () => void; stop: () => void } {
  let timer = setTimeout(onIdle, idleMs);
  return {
    // Only a parsed model delta calls this; a comment or a keep-alive byte is not progress.
    activity: () => { clearTimeout(timer); timer = setTimeout(onIdle, idleMs); },
    stop: () => clearTimeout(timer),
  };
}

export type WorkerCompletion = {
  model: string;
  choices: [{
    index: 0; finish_reason: string | undefined;
    message: { role: 'assistant'; content: string; reasoning_content?: string; refusal?: string;
      tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[] };
  }];
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
};

const MAX_FRAME_CHARS = 2 * 1024 * 1024;
// A provider may label its reasoning either way; both collect under reasoning_content.
const TEXT_FIELDS = [['content', 'content'], ['reasoning_content', 'reasoning_content'], ['reasoning', 'reasoning_content'], ['refusal', 'refusal']] as const;

/** Collect one streamed turn into the complete reply a non-streaming provider
 * would have returned. Every failure is diagnosed locally: no upstream text or
 * key reaches a caller. */
export async function readWorkerCompletion(reply: Response, activity: () => void, signal: AbortSignal): Promise<WorkerCompletion> {
  if (!reply.body || !reply.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) {
    await reply.body?.cancel().catch(() => {});
    throw new Error('Expected worker event stream.');
  }
  const reader = reply.body.getReader();
  const abortReason = () => signal.reason ?? new Error('Worker stream aborted.');
  // An abort cancels the reader, which ends a pending read as a clean close; the loop below then
  // reports the cut by its own reason. Racing each read against one shared promise would instead
  // keep every chunk it delivered alive until the turn ends.
  const onAbort = () => { reader.cancel().catch(() => {}); };
  if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });

  // UTF-8 and frame boundaries are independent of network reads.
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  async function* frames(): AsyncGenerator<string> {
    for (;;) {
      const { value, done } = await reader.read();
      if (signal.aborted) throw abortReason();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      for (let boundary = /\r?\n\r?\n/.exec(buffer); boundary; boundary = /\r?\n\r?\n/.exec(buffer)) {
        const block = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const payload = block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
        if (payload) yield payload;
      }
      if (buffer.length > MAX_FRAME_CHARS) throw new Error('Oversized worker stream frame.');
    }
  }

  const message = { role: 'assistant', content: '', reasoning_content: '', refusal: '' };
  const calls = new Map<number, { id: string; name: string; arguments: string }>();
  let model = '', usage: WorkerCompletion['usage'], finish: string | null | undefined;

  // One data frame. Returns true once the turn is complete.
  const consume = (payload: string): boolean => {
    if (payload === '[DONE]') {
      // The marker ends a finished turn. Without a finish reason the provider stopped early, and
      // what it sent may be half a tool call.
      if (finish === undefined) throw new Error('Incomplete worker stream.');
      return true;
    }
    let chunk: Record<string, any>;
    try { chunk = JSON.parse(payload); } catch { throw new Error('Invalid worker stream event.'); }
    if (!chunk || chunk.error || typeof chunk.model !== 'string' || !Array.isArray(chunk.choices)) throw new Error('Invalid worker stream event.');
    if (!model) model = chunk.model;
    else if (chunk.model !== model) throw new Error('Invalid worker stream event.');
    if (chunk.usage && typeof chunk.usage === 'object') usage = chunk.usage;
    // OpenAI ends with a frame that carries usage alone.
    if (!chunk.choices.length) return false;
    const [choice] = chunk.choices;
    if (chunk.choices.length !== 1 || choice?.index !== 0) throw new Error('Invalid worker choice sequence.');
    const delta = choice.delta ?? {};
    if (delta.tool_calls != null && !Array.isArray(delta.tool_calls)) throw new Error('Invalid worker stream event.');
    // Only a non-empty string is a finish. Anything else, such as "" or false, would stand in for
    // one and let the completion marker release a half-written call.
    const reason = choice.finish_reason;
    if (reason != null && (typeof reason !== 'string' || !reason.trim())) throw new Error('Invalid worker stream event.');
    if (finish !== undefined) {
      // OpenRouter instead ends with a usage frame whose empty delta repeats the finish reason.
      // It is accounting, not a second turn: nothing in it may add output or change the finish.
      const silent = !TEXT_FIELDS.some(([field]) => typeof delta[field] === 'string' && delta[field]) && !delta.tool_calls?.length;
      if (!silent || (reason != null && reason !== finish)) throw new Error('Invalid worker choice sequence.');
      return false;
    }
    let progressed = false;
    for (const [field, target] of TEXT_FIELDS) {
      const text = delta[field];
      if (typeof text === 'string' && text) { message[target] += text; progressed = true; }
    }
    for (const fragment of delta.tool_calls ?? []) {
      if (!Number.isSafeInteger(fragment?.index) || fragment.index < 0) throw new Error('Invalid worker tool index.');
      const fn = fragment.function;
      // Anything else would be dropped silently, and AGY would run a call with a wrong name or arguments.
      if (fn != null && typeof fn !== 'object') throw new Error('Invalid worker stream event.');
      if (fn?.name != null && typeof fn.name !== 'string') throw new Error('Invalid worker stream event.');
      if (fn?.arguments != null && typeof fn.arguments !== 'string') throw new Error('Invalid worker stream event.');
      const call = calls.get(fragment.index) ?? { id: '', name: '', arguments: '' };
      if (typeof fragment.id === 'string') call.id = fragment.id;
      if (fn?.name) { call.name += fn.name; progressed = true; }
      if (fn?.arguments) { call.arguments += fn.arguments; progressed = true; }
      calls.set(fragment.index, call);
    }
    if (progressed) activity();
    if (reason != null) finish = reason;
    return false;
  };

  try {
    let complete = false;
    for await (const payload of frames()) if (consume(payload)) { complete = true; break; }
    if (!complete) throw new Error('Incomplete worker stream.');
    // Token exhaustion can cut an argument in half: report the limit, never a call to run.
    const tool_calls = [...calls].sort(([a], [b]) => a - b)
      .map(([, call]) => ({ id: call.id, type: 'function' as const, function: { name: call.name, arguments: call.arguments } }));
    return {
      model,
      choices: [{
        index: 0, finish_reason: finish ?? undefined,
        message: {
          role: 'assistant', content: message.content,
          ...(message.reasoning_content ? { reasoning_content: message.reasoning_content } : {}),
          ...(message.refusal ? { refusal: message.refusal } : {}),
          ...(tool_calls.length && finish !== 'length' ? { tool_calls } : {}),
        },
      }],
      ...(usage ? { usage } : {}),
    };
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
