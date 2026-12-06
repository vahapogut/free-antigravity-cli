import { inactivityClock, readWorkerCompletion, WORKER_IDLE_MS } from '../src/proxy/workerStream';

type Piece = string | { pause: number; text: string };
const encoder = new TextEncoder();
const data = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
const DONE = 'data: [DONE]\n\n';
const delta = (d: object, finish_reason: string | null = null, model = 'worker') =>
  data({ model, choices: [{ index: 0, delta: d, finish_reason }] });
const idle = new AbortController().signal;

// A provider's event stream as fetch delivers it: arbitrary read boundaries and timing.
const eventStream = (pieces: Piece[], hold = false, type = 'text/event-stream') =>
  new Response(new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (const piece of pieces) {
          if (typeof piece !== 'string') await new Promise((resolve) => setTimeout(resolve, piece.pause));
          controller.enqueue(encoder.encode(typeof piece === 'string' ? piece : piece.text));
        }
        if (!hold) controller.close();
      } catch { /* the reader left early */ }
    },
  }), { headers: { 'content-type': type } });

// The reader under an inactivity clock, the way servePinnedWorker uses it.
const timed = async (pieces: Piece[], hold = false, idleMs = 200) => {
  const controller = new AbortController();
  const clock = inactivityClock(() => controller.abort(new Error('silent worker')), idleMs);
  try { return await readWorkerCompletion(eventStream(pieces, hold), clock.activity, controller.signal); }
  finally { clock.stop(); }
};

describe('pinned worker stream', () => {
  test('collects a streamed turn into one complete reply', async () => {
    const completion = await readWorkerCompletion(eventStream([
      delta({ role: 'assistant', reasoning_content: 'inspect ' }),
      delta({ reasoning_content: 'the file', content: 'Let me ' }),
      delta({ content: 'look.', tool_calls: [{ index: 0, id: 'call1', function: { name: 'view_', arguments: '' } }] }),
      delta({ tool_calls: [{ index: 0, function: { name: 'file', arguments: '{"Path":"sam' } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: 'ple.txt"}' } }] }, 'tool_calls'),
      data({ model: 'worker', choices: [], usage: { prompt_tokens: 400000, completion_tokens: 10, total_tokens: 400010 } }),
      DONE,
    ]), () => {}, idle);
    expect(completion).toEqual({
      model: 'worker',
      choices: [{
        index: 0, finish_reason: 'tool_calls',
        message: {
          role: 'assistant', content: 'Let me look.', reasoning_content: 'inspect the file',
          tool_calls: [{ id: 'call1', type: 'function', function: { name: 'view_file', arguments: '{"Path":"sample.txt"}' } }],
        },
      }],
      usage: { prompt_tokens: 400000, completion_tokens: 10, total_tokens: 400010 },
    });
  });

  test('splits frames on their boundaries, not on network reads', async () => {
    const completion = await readWorkerCompletion(eventStream([
      'data: {"model":"wor', 'ker","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\r\n: comment\r\n\r\nda', 'ta: [DONE]\n\n',
    ]), () => {}, idle);
    expect(completion.choices[0].message.content).toBe('hi');
  });

  test('keeps a refusal-only reply visible', async () => {
    const completion = await readWorkerCompletion(eventStream([delta({ refusal: 'I cannot read that file.' }, 'stop'), DONE]), () => {}, idle);
    expect(completion.choices[0].message).toEqual({ role: 'assistant', content: '', refusal: 'I cannot read that file.' });
  });

  // Token exhaustion can cut an argument in half: report the limit, never a call to run.
  test('never hands out a tool call from a turn cut off by the token limit', async () => {
    const completion = await readWorkerCompletion(eventStream([
      delta({ tool_calls: [{ index: 0, id: 'call1', function: { name: 'view_file', arguments: '{"Path":"sam' } }] }, 'length'), DONE,
    ]), () => {}, idle);
    expect(completion.choices[0]).toMatchObject({ finish_reason: 'length' });
    expect(completion.choices[0].message.tool_calls).toBeUndefined();
  });

  // OpenRouter closes every stream with a usage chunk whose empty delta repeats the finish
  // reason, instead of OpenAI's usage chunk with no choices.
  test.each<[string, object, string]>([
    ['a text answer', { content: 'done' }, 'stop'],
    ['a tool call', { tool_calls: [{ index: 0, id: 'call1', function: { name: 'view_file', arguments: '{"Path":"sample.txt"}' } }] }, 'tool_calls'],
  ])('keeps the usage from a final frame that repeats the finish of %s', async (_label, deltaText, finish) => {
    const completion = await readWorkerCompletion(eventStream([
      delta(deltaText, finish),
      data({ model: 'worker', choices: [{ index: 0, delta: { content: '', role: 'assistant' }, finish_reason: finish }],
        usage: { prompt_tokens: 400000, completion_tokens: 10, total_tokens: 400010 } }),
      DONE,
    ]), () => {}, idle);
    expect(completion).toMatchObject({
      choices: [{ finish_reason: finish, message: finish === 'tool_calls'
        ? { tool_calls: [{ id: 'call1', function: { name: 'view_file', arguments: '{"Path":"sample.txt"}' } }] }
        : { content: 'done' } }],
      usage: { prompt_tokens: 400000, completion_tokens: 10, total_tokens: 400010 },
    });
  });

  test.each<[string, Piece[], string]>([
    ['ends without a completion marker', [delta({ content: 'partial' }, 'stop')], 'Incomplete worker stream.'],
    ['ends with its completion marker before any finish', [delta({ content: 'partial' }), DONE], 'Incomplete worker stream.'],
    ['ends with its completion marker before its tool call finishes', [delta({ tool_calls: [{ index: 0, id: 'call1', function: { name: 'view_file', arguments: '{"Path":"sam' } }] }), DONE], 'Incomplete worker stream.'],
    ['carries an error event', [data({ error: { message: 'private upstream diagnostic' } }), DONE], 'Invalid worker stream event.'],
    ['carries an unparsable event', ['data: {not json}\n\n'], 'Invalid worker stream event.'],
    ['changes model mid-stream', [delta({ content: 'a' }), delta({ content: 'b' }, null, 'other-worker')], 'Invalid worker stream event.'],
    ['carries two choices', [data({ model: 'worker', choices: [{ index: 0, delta: {} }, { index: 1, delta: {} }] })], 'Invalid worker choice sequence.'],
    ['continues after its finish', [delta({ content: 'a' }, 'stop'), delta({ content: 'b' })], 'Invalid worker choice sequence.'],
    ['reports a second, different finish', [delta({ content: 'a' }, 'stop'), delta({}, 'length')], 'Invalid worker choice sequence.'],
    ['carries a tool call after its finish', [delta({ content: 'a' }, 'stop'), delta({ tool_calls: [{ index: 0, function: { name: 'view_file', arguments: '{}' } }] }, 'stop')], 'Invalid worker choice sequence.'],
    ['carries a tool call without a usable index', [delta({ tool_calls: [{ function: { name: 'view_file', arguments: '{}' } }] })], 'Invalid worker tool index.'],
    ['carries a tool name that is not text', [delta({ tool_calls: [{ index: 0, function: { name: 7, arguments: '{}' } }] })], 'Invalid worker stream event.'],
    ['carries a tool argument that is not text', [delta({ tool_calls: [{ index: 0, function: { name: 'view_file', arguments: { Path: 'sample.txt' } } }] })], 'Invalid worker stream event.'],
  ])('fails a stream that %s', async (_label, pieces, message) => {
    await expect(readWorkerCompletion(eventStream(pieces), () => {}, idle)).rejects.toThrow(message);
  });

  test.each<[string, unknown]>([['an empty string', ''], ['a boolean', false], ['a number', 0]])('fails a turn whose finish reason is %s', async (_label, reason) => {
    await expect(readWorkerCompletion(eventStream([
      delta({ tool_calls: [{ index: 0, id: 'call1', function: { name: 'view_file', arguments: '' } }] }),
      data({ model: 'worker', choices: [{ index: 0, delta: {}, finish_reason: reason }] }),
      DONE,
    ]), () => {}, idle)).rejects.toThrow('Invalid worker stream event.');
  });

  test('fails an answer that is not an event stream', async () => {
    await expect(readWorkerCompletion(eventStream([DONE], false, 'application/json'), () => {}, idle))
      .rejects.toThrow('Expected worker event stream.');
  });

  test('never cuts a turn that keeps producing, however long it takes', async () => {
    const fragments = [
      delta({ reasoning_content: 'still thinking ' }),
      delta({ content: 'work' }),
      delta({ tool_calls: [{ index: 0, function: { arguments: '{' } }] }),
    ];
    // Thirty fragments across 3 s outlast three one-second windows, with each fragment type in
    // turn. Every fragment leaves a loaded runner 900 ms before its window would close, and the
    // explicit test timeout keeps that runner from failing on Jest's default 5 s instead.
    const completion = await timed([
      ...Array.from({ length: 30 }, (_, i) => ({ pause: 100, text: fragments[i % 3] })),
      delta({}, 'stop'), DONE,
    ], false, 1000);
    expect(completion.choices[0].message.content).toBe('work'.repeat(10));
    expect(completion.choices[0].message.reasoning_content).toBe('still thinking '.repeat(10));
  }, 10_000);

  test('cuts a turn that stays silent for a whole window', async () => {
    await expect(timed([delta({ content: 'first' })], true)).rejects.toThrow('silent worker');
  });

  test('does not treat a comment frame as activity', async () => {
    // The comments outlast the window. A clock that counted them would let this turn finish
    // instead of cutting it.
    await expect(timed([
      delta({ content: 'first' }),
      ...Array.from({ length: 15 }, () => ({ pause: 40, text: ': keep-alive\n\n' })),
      delta({}, 'stop'), DONE,
    ])).rejects.toThrow('silent worker');
  });

  test('counts each text, reasoning and tool fragment as activity, and nothing else', async () => {
    const activity = jest.fn();
    await readWorkerCompletion(eventStream([
      delta({ role: 'assistant' }), // announcing a role is not output
      delta({ reasoning_content: 'think' }),
      delta({ reasoning: ' more' }),
      ': keep-alive\n\n',
      delta({ content: 'hi' }),
      delta({ tool_calls: [{ index: 0, id: 'call1', function: { name: 'view_' } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: '{}' } }] }, 'tool_calls'),
      data({ model: 'worker', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
      DONE,
    ]), activity, idle);
    expect(activity).toHaveBeenCalledTimes(5);
  });

  test('stops the clock when the turn ends', async () => {
    const onIdle = jest.fn();
    inactivityClock(onIdle, 20).stop();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(onIdle).not.toHaveBeenCalled();
  });

  test('uses a five-minute window', () => {
    expect(WORKER_IDLE_MS).toBe(300_000);
  });
});
