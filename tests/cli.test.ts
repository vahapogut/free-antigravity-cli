/**
 * What the wrapper prints itself when it hands over to agy.
 * agy has machine-readable modes (--output-format json, stream-json, the acp stdio server), so
 * stdout must carry agy's output and nothing else. agy, the proxy and the patch are replaced here.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { EventEmitter } from 'events';

const mockLaunched: string[][] = [];
const mockTouched: string[] = [];
/** The agy processes the wrapper started; emitting 'exit' ends one. */
const mockChildren: EventEmitter[] = [];

jest.mock('../src/proxy', () => ({
  startProxy: jest.fn(async () => 50998),
  stopProxy: jest.fn(async () => undefined),
  getProxyPort: () => 50998,
}));
jest.mock('../src/agy', () => ({
  locateAgy: jest.requireActual('../src/agy').locateAgy,
  readAgyVersion: () => '1.5.6',
  launchAgy: (_binPath: string, args: string[]) => {
    mockLaunched.push(args);
    const child = Object.assign(new (jest.requireActual<typeof import('events')>('events').EventEmitter)(), { kill: () => true });
    mockChildren.push(child);
    return child;
  },
}));
jest.mock('../src/agyPatch', () => ({
  ensureAgyPatched: (binPath: string) => {
    mockTouched.push(`patch ${binPath}`);
    return { status: 'patched', backup: 'agy.bak-1.5.6-2026-11-12T00-00-00-000Z' };
  },
  restoreAgy: (binPath: string) => {
    mockTouched.push(`restore ${binPath}`);
    return { status: 'not-patched' };
  },
}));
jest.mock('../src/manifest', () => ({ checkAgyCompatibility: async () => undefined }));

async function waitFor(condition: () => boolean, limitMs = 5000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > limitMs) throw new Error('timed out waiting for the wrapper to start agy');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('handing over to agy', () => {
  const previousArgv = process.argv;
  const previousBin = process.env.AGY_BIN;
  let interruptListeners: unknown[] = [];

  beforeEach(() => {
    mockLaunched.length = 0;
    mockTouched.length = 0;
    mockChildren.length = 0;
    interruptListeners = process.listeners('SIGINT');
  });

  afterEach(() => {
    process.exitCode = undefined;
    process.argv = previousArgv;
    if (previousBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = previousBin;
    for (const listener of process.listeners('SIGINT')) {
      if (!interruptListeners.includes(listener)) process.removeListener('SIGINT', listener);
    }
    jest.restoreAllMocks();
  });

  test('prints its own status on stderr and leaves stdout to agy', async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      stdout.push(String(chunk));
      return true;
    }) as never);
    jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void stdout.push(args.join(' ')));
    jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void stderr.push(args.join(' ')));
    // Any existing file will do: agy itself is replaced by the mocks above.
    process.env.AGY_BIN = process.execPath;
    process.argv = ['node', 'cli.js', '-p', 'hello', '--output-format', 'json'];

    jest.isolateModules(() => {
      require('../src/cli');
    });
    await waitFor(() => mockLaunched.length > 0);

    expect(mockLaunched).toEqual([['-p', 'hello', '--output-format', 'json']]);
    expect(stdout.join('')).toBe('');
    // The status lines are still there for a person to read.
    expect(stderr.join('\n')).toMatch(/patched/);
    expect(stderr.join('\n')).toMatch(/proxy.*50998/i);
  });

  // A typo in AGY_BIN must not make the wrapper patch, restore or start a different agy.
  test.each([
    ['starting agy', ['-p', 'hello']],
    ['restore', ['restore']],
  ])('stops before %s when AGY_BIN names a missing file', async (_name, args) => {
    const stderr: string[] = [];
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => void stderr.push(parts.join(' ')));
    const missing = process.execPath + '.does-not-exist';
    process.env.AGY_BIN = missing;
    process.argv = ['node', 'cli.js', ...args];

    jest.isolateModules(() => {
      require('../src/cli');
    });
    await waitFor(() => stderr.length > 0 || process.exitCode !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(mockTouched).toEqual([]);
    expect(mockLaunched).toEqual([]);
    expect(stderr.join('\n')).toContain('AGY_BIN');
    expect(stderr.join('\n')).toContain(missing);
    expect(process.exitCode).toBe(1);
  });

  test('configure names the problem instead of another agy', async () => {
    const lines: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => void lines.push(parts.join(' ')));
    jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => void lines.push(parts.join(' ')));
    const missing = process.execPath + '.does-not-exist';
    process.env.AGY_BIN = missing;
    process.argv = ['node', 'cli.js', 'configure'];

    jest.isolateModules(() => {
      require('../src/cli');
    });
    await waitFor(() => lines.some((line) => line.startsWith('agy binary')));

    const line = lines.find((entry) => entry.startsWith('agy binary'))!;
    expect(line).toContain('AGY_BIN');
    expect(line).toContain(missing);
  });

  // agy redraws the whole terminal. A message the proxy prints meanwhile lands in the middle of
  // its screen, and without a network there is one for every request agy tries (#29).
  describe('proxy messages while agy runs', () => {
    const logPath = path.join(process.env.FREE_ANTIGRAVITY_HOME!, 'proxy.log');
    const previousIsTTY = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
    /** Everything that reached the terminal since agy was started. */
    let terminal: string[];
    let log: typeof import('../src/logger').log;

    /** Returns what was printed before agy started. */
    async function startWith(stderrIsTerminal: boolean, args: string[] = []): Promise<string> {
      Object.defineProperty(process.stderr, 'isTTY', { value: stderrIsTerminal, configurable: true });
      const capture = (...parts: unknown[]) => void terminal.push(parts.map(String).join(' '));
      for (const method of ['log', 'warn', 'error', 'debug'] as const) jest.spyOn(console, method).mockImplementation(capture);
      jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      process.env.AGY_BIN = process.execPath;
      process.argv = ['node', 'cli.js', ...args];
      jest.isolateModules(() => {
        log = require('../src/logger').log;
        require('../src/cli');
      });
      await waitFor(() => mockChildren.length > 0);
      return terminal.splice(0).join('\n');
    }

    async function endAgy(code: number): Promise<void> {
      mockChildren[0].emit('exit', code);
      await waitFor(() => (process.exit as unknown as jest.Mock).mock.calls.length > 0);
    }

    const offline = () => new Error('getaddrinfo ENOTFOUND daily-cloudcode-pa.googleapis.com');

    beforeEach(() => {
      terminal = [];
      fs.rmSync(logPath, { force: true });
    });

    afterEach(() => {
      if (previousIsTTY) Object.defineProperty(process.stderr, 'isTTY', previousIsTTY);
      else delete (process.stderr as { isTTY?: boolean }).isTTY;
      delete process.env.ANTIGRAVITY_DEBUG;
      fs.rmSync(logPath, { force: true });
    });

    test('go to a file, and the wrapper names it once agy has exited', async () => {
      await startWith(true);

      log.error('[Proxy] Google Forwarding Error:', offline());
      log.error('[Proxy] Google Forwarding Error:', offline());
      log.warn('[Proxy] SSL verification DISABLED for models/local');

      expect(terminal).toEqual([]);
      const written = fs.readFileSync(logPath, 'utf-8');
      expect(written.match(/getaddrinfo ENOTFOUND daily-cloudcode-pa\.googleapis\.com/g)).toHaveLength(2);
      expect(written).toContain('SSL verification DISABLED for models/local');

      await endAgy(3);
      expect(terminal).toHaveLength(1);
      expect(terminal[0]).toContain('3 problems');
      expect(terminal[0]).toContain(logPath);
      expect(process.exit).toHaveBeenCalledWith(3);
    });

    test('leave nothing to say when there were none', async () => {
      expect(await startWith(true)).not.toContain(logPath);
      await endAgy(0);
      expect(terminal).toEqual([]);
    });

    test('are printed again after agy has exited', async () => {
      await startWith(true);
      await endAgy(0);
      log.error('[Proxy] late message');
      expect(terminal.join('\n')).toContain('late message');
    });

    // --debug fills the same file, so nothing on the screen would show that it works.
    test('have their file named before agy starts when --debug is given', async () => {
      expect(await startWith(true, ['--debug'])).toContain(logPath);
      log.info('[Proxy] POST /v1internal:loadCodeAssist');
      expect(terminal).toEqual([]);
      expect(fs.readFileSync(logPath, 'utf-8')).toContain('POST /v1internal:loadCodeAssist');
    });

    // An editor or a script reads them there.
    test('stay on stderr when it is not a terminal', async () => {
      await startWith(false);
      log.error('[Proxy] Google Forwarding Error:', offline());
      expect(terminal.join('\n')).toContain('Google Forwarding Error');
      expect(fs.existsSync(logPath)).toBe(false);
    });
  });
});
