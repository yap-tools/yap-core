/**
 * Which instance a command talks to: always the one in its instance directory
 * (see dir.ts). The CLI is the operator's tool and runs on the instance host,
 * so the target is that directory, the base URL from its .env, and the sysadmin
 * key from that same .env. The file is read only when a command asks for either,
 * so one that needs neither (help, version) works beside a .env it can't read.
 * It never holds a user's access key: people reach their content over MCP (/mcp)
 * and REST (/v1).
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

/**
 * `readableBy` is set for an instance found by `--name`: its .env is read
 * strictly, and an unreadable one says who can read it (the unit's user).
 */
export function localTarget(cwd: string, env: Env = process.env, opts: { readableBy?: string } = {}): Target {
  let loaded: Env | undefined;
  const instanceEnv = () => (loaded ??= loadInstanceEnv(cwd, env, opts));
  return {
    get baseUrl() {
      return instanceBaseUrl(instanceEnv());
    },
    sysKey: () => instanceSysadminKey(instanceEnv()),
  };
}
