import { runInit, type RunInitOptions, type InitSummary } from './init.js';

/** Rescan is identical to init for now — discovery + reconcile + delta-embed. */
export async function runRescan(opts: RunInitOptions = {}): Promise<InitSummary> {
  return runInit(opts);
}
