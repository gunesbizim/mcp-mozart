import chokidar, { type FSWatcher } from 'chokidar';
import { debounceAsync } from '../util/debounce.js';
import { type Logger, nullLogger } from '../util/log.js';

export interface WatcherHandle {
  close(): Promise<void>;
  /** For tests: await any pending debounced fire. */
  flush(): Promise<void>;
}

export interface WatcherOptions {
  paths: string[];
  onChange: () => Promise<void>;
  debounceMs?: number;
  log?: Logger;
}

export function startWatcher(opts: WatcherOptions): WatcherHandle {
  const log = opts.log ?? nullLogger();
  const debounceMs = opts.debounceMs ?? 1000;

  const wrappedOnChange = async () => {
    try {
      await opts.onChange();
    } catch (err) {
      log.error({ err: (err as Error).message }, 'watcher_onchange_failed');
    }
  };

  const debounced = debounceAsync(wrappedOnChange, debounceMs);

  const watcher: FSWatcher = chokidar.watch(opts.paths, {
    persistent: true,
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 50, pollInterval: 25 },
  });

  watcher.on('add', () => debounced.call());
  watcher.on('change', () => debounced.call());
  watcher.on('unlink', () => debounced.call());
  watcher.on('error', (err) => log.warn({ err: (err as Error).message }, 'watcher_error'));

  return {
    async close() {
      await debounced.flush();
      await watcher.close();
    },
    async flush() {
      await debounced.flush();
    },
  };
}
