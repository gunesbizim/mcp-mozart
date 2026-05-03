#!/usr/bin/env node
import { Command } from 'commander';
import { runInit } from './init.js';
import { runStatus } from './status.js';
import { runRescan } from './rescan.js';
import { runEval } from './eval.js';
import { startStdioServer } from '../server/stdio.js';
import { VERSION } from '../index.js';

const program = new Command();

program
  .name('mozart')
  .description('mcp-mozart — recommender MCP server')
  .version(VERSION);

program
  .command('init')
  .description('Discover MCPs and build the capability index')
  .option('--config <path>', 'Use this .mcp.json path instead of probing')
  .option('--verbose', 'Debug-level logging')
  .option('--augment', 'Use Claude (requires ANTHROPIC_API_KEY) to enrich thin descriptions and mine CLAUDE.md routing hints')
  .action(async (opts: { config?: string; verbose?: boolean; augment?: boolean }) => {
    try {
      await runInit({
        configPath: opts.config,
        verbose: opts.verbose,
        augment: opts.augment,
        pretty: true,
      });
    } catch (err) {
      console.error('init failed:', (err as Error).message);
      process.exit(2);
    }
  });

program
  .command('status')
  .description('Print current state of the installation')
  .action(async () => {
    try {
      await runStatus();
    } catch (err) {
      console.error('status failed:', (err as Error).message);
      process.exit(1);
    }
  });

program
  .command('rescan')
  .description('Re-run discovery, re-embed only changed tools')
  .option('--config <path>', 'Use this .mcp.json path instead of probing')
  .option('--verbose', 'Debug-level logging')
  .action(async (opts: { config?: string; verbose?: boolean }) => {
    try {
      await runRescan({
        configPath: opts.config,
        verbose: opts.verbose,
        pretty: true,
      });
    } catch (err) {
      console.error('rescan failed:', (err as Error).message);
      process.exit(2);
    }
  });

program
  .command('eval')
  .description('Replay gold set queries and report routing accuracy')
  .option('--bootstrap', 'Interactively generate gold-set entries from indexed tools (requires ANTHROPIC_API_KEY)')
  .action(async (opts: { bootstrap?: boolean }) => {
    try {
      await runEval({ bootstrap: opts.bootstrap });
    } catch (err) {
      console.error('eval failed:', (err as Error).message);
      process.exit(2);
    }
  });

program
  .command('serve')
  .description('Start the MCP server (stdio)')
  .action(async () => {
    try {
      await startStdioServer();
    } catch (err) {
      console.error('serve failed:', (err as Error).message);
      process.exit(2);
    }
  });

program.parseAsync(process.argv).catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
