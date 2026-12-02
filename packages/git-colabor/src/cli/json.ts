import type { JsonResult, Warning } from '../core/types.js';
import { toErrorPayload } from '../core/errors.js';

export function ok(data: unknown, warnings?: Warning[]): JsonResult {
  return warnings && warnings.length > 0 ? { ok: true, data, warnings } : { ok: true, data };
}

export function failFromError(e: unknown): JsonResult {
  return { ok: false, error: toErrorPayload(e), data: null };
}

export type EmitOpts = { json: boolean; human?: (r: JsonResult) => string };

/**
 * Print the result (JSON to stdout, or human text) and exit with the proper code.
 *
 * The exit happens in the write's flush callback, never right after the
 * write: `process.exit()` drops whatever libuv is still flushing, and once
 * the result outgrows the pipe buffer (64 KiB — a big `identity status`) a
 * reader that is busy for a moment receives the JSON cut off mid-way.
 * Returns before that exit; callers must not count on it blocking.
 */
export function emit(result: JsonResult, opts: EmitOpts): void {
  const code = result.ok ? 0 : result.error.exitCode;
  const exitWhenFlushed = (stream: NodeJS.WriteStream, text: string): void => {
    stream.write(text, () => process.exit(code));
  };
  if (opts.json) {
    exitWhenFlushed(process.stdout, JSON.stringify(result) + '\n');
  } else if (opts.human) {
    const txt = opts.human(result);
    if (txt) exitWhenFlushed(result.ok ? process.stdout : process.stderr, txt.endsWith('\n') ? txt : `${txt}\n`);
    else process.exit(code);
  } else {
    process.exit(code);
  }
}
