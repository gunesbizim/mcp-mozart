import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function userHome(): string {
  return process.env.MOZART_HOME ?? join(homedir(), '.mozart');
}

export function projectHome(): string {
  return process.env.MOZART_PROJECT_HOME ?? resolve('.mozart');
}

export function indexPath(): string {
  return join(userHome(), 'index.json');
}

export function userConfigPath(): string {
  return join(userHome(), 'config.json');
}

export function modelsDir(): string {
  return join(userHome(), 'models');
}

export function goldSetPath(): string {
  return join(projectHome(), 'gold.json');
}

export function standardConfigPaths(): string[] {
  const paths: string[] = [];
  if (process.env.MOZART_MCP_CONFIG) {
    paths.push(resolve(process.env.MOZART_MCP_CONFIG));
    return paths;
  }
  paths.push(resolve('.mcp.json'));
  paths.push(join(homedir(), '.claude.json'));
  paths.push(join(homedir(), '.mcp.json'));
  return paths;
}
