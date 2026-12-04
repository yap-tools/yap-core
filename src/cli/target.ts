/**
 * Which instance a command talks to: always the one in its instance directory
 * (see dir.ts). The CLI is the operator's tool and runs on the instance host,
 * so the target is that directory, the base URL from its .env, and the sysadmin key from
 * that same .env, read only when a command sends a request. It never holds a
 * user's access key: people reach their content over MCP (/mcp) and REST (/v1).
 */
import { instanceBaseUrl, instanceSysadminKey, loadInstanceEnv } from "../instance/env.js";

type Env = Record<string, string | undefined>;

export interface Target {
  baseUrl: string;
  sysKey(): string;
}

export function isHelpFlag(arg: string | undefined): boolean {
  return arg === "--help" || arg === "-h";
}

export function localTarget(cwd: string, env: Env = process.env): Target {
  const instanceEnv = loadInstanceEnv(cwd, env);
  return {
    baseUrl: instanceBaseUrl(instanceEnv),
    sysKey: () => instanceSysadminKey(instanceEnv),
  };
}
