import * as fs from 'fs';
import * as path from 'path';
import { format } from 'util';

type LogFn = (message: string, ...args: unknown[]) => void;

const isDebug = () => process.env.ANTIGRAVITY_DEBUG === 'true';

/** A log file larger than this is set aside as "<file>.1", replacing the one set aside before. */
const MAX_LOG_FILE_BYTES = 1024 * 1024;

/** Where messages go instead of the terminal, or null. */
let logFile: string | null = null;
let problems = 0;

/**
 * Sends messages to a file until the returned function is called, which says how many warnings and
 * errors were written. agy redraws the whole terminal while it runs, so anything printed there
 * meanwhile lands in the middle of its screen.
 */
export function logToFile(file: string): () => number {
  logFile = file;
  problems = 0;
  return () => {
    logFile = null;
    return problems;
  };
}

/** False when the message belongs on the terminal. */
function writtenToFile(level: 'INFO' | 'WARN' | 'ERROR' | 'DEBUG', message: string, args: unknown[]): boolean {
  if (logFile === null) return false;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > MAX_LOG_FILE_BYTES) fs.renameSync(logFile, `${logFile}.1`);
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${format(`[${level}] ${message}`, ...args)}\n`, { mode: 0o600 });
    if (level === 'WARN' || level === 'ERROR') problems += 1;
  } catch {
    // The proxy keeps working without its log, and the terminal still belongs to agy.
  }
  return true;
}

export const log = {
  info: ((message: string, ...args: unknown[]) => {
    if (isDebug() && !writtenToFile('INFO', message, args)) console.log(`[INFO] ${message}`, ...args);
  }) as LogFn,
  warn: ((message: string, ...args: unknown[]) => {
    // Warnings are kept visible but styled
    if (!writtenToFile('WARN', message, args)) console.warn(`[WARN] ${message}`, ...args);
  }) as LogFn,
  error: ((message: string, ...args: unknown[]) => {
    // Errors are always critical and visible
    if (!writtenToFile('ERROR', message, args)) console.error(`[ERROR] ${message}`, ...args);
  }) as LogFn,
  debug: ((message: string, ...args: unknown[]) => {
    if (isDebug() && !writtenToFile('DEBUG', message, args)) console.debug(`[DEBUG] ${message}`, ...args);
  }) as LogFn,
};

const CREDENTIAL_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'x-goog-api-key', 'x-api-key', 'api-key']);

/** Request headers for a log line, with the values of credential headers removed. */
export function describeHeaders(headers: Record<string, string | string[] | undefined>): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [name, CREDENTIAL_HEADERS.has(name.toLowerCase()) ? '[redacted]' : value]),
    ),
  );
}

/** Request target for a log line, with credential query parameters removed. */
export function describeTarget(target: string | undefined): string {
  return (target || '').replace(/([?&](?:key|api_key|access_token|token)=)[^&#]*/gi, '$1[redacted]');
}
