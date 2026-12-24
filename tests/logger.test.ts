/** The log file that takes the proxy's messages while agy draws on the terminal (#29). */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadModels } from '../src/config';
import { log, logToFile } from '../src/logger';
import { getModelsPath } from '../src/paths';

let directory: string;
let file: string;
/** Everything that reached the terminal in the current test. */
let terminal: string[];
let backToTerminal: () => number;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'free-agy-log-'));
  file = path.join(directory, 'proxy.log');
  terminal = [];
  for (const method of ['log', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(console, method).mockImplementation((...args: unknown[]) => void terminal.push(args.map(String).join(' ')));
  }
  backToTerminal = logToFile(file);
});

afterEach(() => {
  backToTerminal();
  jest.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

test('keeps the newest messages and stays small', () => {
  const filler = 'x'.repeat(100_000);
  for (let i = 1; i <= 60; i++) log.error(`message ${i} ${filler}`);

  const total = fs.readdirSync(directory).reduce((sum, name) => sum + fs.statSync(path.join(directory, name)).size, 0);
  expect(total).toBeLessThan(3 * 1024 * 1024);
  expect(fs.readFileSync(file, 'utf-8')).toContain('message 60 ');
});

test('takes the --debug request lines as well', () => {
  const previous = process.env.ANTIGRAVITY_DEBUG;
  process.env.ANTIGRAVITY_DEBUG = 'true';
  try {
    log.info('[Proxy] POST /v1internal:loadCodeAssist');
    log.debug('[Proxy] partial chunk');
  } finally {
    if (previous === undefined) delete process.env.ANTIGRAVITY_DEBUG;
    else process.env.ANTIGRAVITY_DEBUG = previous;
  }

  expect(terminal).toEqual([]);
  expect(fs.readFileSync(file, 'utf-8')).toMatch(/\[INFO\] \[Proxy\] POST \/v1internal:loadCodeAssist\n.*\[DEBUG\] \[Proxy\] partial chunk\n/);
  // They are not problems.
  expect(backToTerminal()).toBe(0);
});

// The proxy reads models.json on every request, so this is found while agy is on screen.
test('takes the report about a damaged models.json', () => {
  fs.writeFileSync(getModelsPath(), '{ damaged');
  try {
    expect(loadModels()).toEqual([]);
  } finally {
    fs.rmSync(getModelsPath(), { force: true });
  }

  expect(terminal).toEqual([]);
  expect(fs.readFileSync(file, 'utf-8')).toContain('Failed to load models');
  expect(backToTerminal()).toBe(1);
});

test('a file that cannot be written neither stops the proxy nor reaches the terminal', () => {
  backToTerminal();
  backToTerminal = logToFile(directory);

  expect(() => log.error('[Proxy] Google Forwarding Error:', new Error('offline'))).not.toThrow();
  expect(terminal).toEqual([]);
  // The wrapper would otherwise send the user to a file that is not there.
  expect(backToTerminal()).toBe(0);
});

// Without a saved model there is no configuration directory yet.
test('creates the directory of the log file', () => {
  backToTerminal();
  file = path.join(directory, 'not-there-yet', 'proxy.log');
  backToTerminal = logToFile(file);

  log.error('[Proxy] Google Forwarding Error:', new Error('offline'));
  expect(fs.readFileSync(file, 'utf-8')).toContain('offline');
});

// Provider error texts can name the account.
test('is readable only by its owner', () => {
  log.warn('anything');
  if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
});
