import { join } from "node:path";

import {
  defaultDevelopmentExtensions,
  type DevelopmentExtensionSelection,
} from "#compiler/development-extensions.js";
import type { DevelopmentCliOptions } from "#cli/dev/command-options.js";
import { loadDevelopmentEnvironmentFiles } from "#cli/dev/environment.js";
import {
  startInProcessHttpServer,
  type InProcessHttpServerHandle,
} from "#cli/dev/in-process-http.js";
import type { SessionAuthContext } from "#context/keys.js";
import { createSession, type EmbeddedSession } from "#embed/session.js";
import { watchAgent, type WatchAgentReloadEvent, type WatchedAgent } from "#embed/watch-agent.js";
import type {
  DevelopmentServer,
  DevelopmentServerHandle,
  DevelopmentServerOptions,
} from "#internal/nitro/host/types.js";
import { installInProcessLocalDevCapability } from "#runtime/local-dev-capability.js";
import { codeSandbox } from "#runtime/sandbox/code-sandbox.js";
import { HostSandbox } from "#sandbox/providers/host.js";
import type { SessionHandle } from "#shared/session.js";
import type { NeedsBuildError } from "#embed/needs-build-error.js";

const LOCAL_DEV_IDENTITY: SessionAuthContext = {
  attributes: {},
  authenticator: "local-dev",
  principalId: "local-dev",
  principalType: "local-dev",
};

export interface InProcessDevHandle {
  readonly watched: WatchedAgent;
  createSession(): Promise<SessionHandle>;
  close(): Promise<void>;
}

export interface StartInProcessDevOptions {
  readonly appRoot: string;
  readonly agentRoot?: string;
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly onReload?: (event: WatchAgentReloadEvent) => void;
  readonly onNeedsBuild?: (error: NeedsBuildError, changedPath?: string) => void;
  readonly onError?: (error: unknown, changedPath?: string) => void;
}

export function canTryInProcessDev(input: {
  readonly mode: "tui" | "headless";
  readonly options: DevelopmentCliOptions;
}): boolean {
  if (process.env.EVE_DEV_SERVER === "1") return false;
  if (input.mode !== "tui") return false;
  if (input.options.port !== undefined || input.options.host !== undefined) return false;
  if (input.options.url !== undefined) return false;
  if (input.options.resume === true) return false;
  return true;
}

export async function startInProcessDev(
  options: StartInProcessDevOptions,
): Promise<InProcessDevHandle> {
  await loadDevelopmentEnvironmentFiles(options.appRoot);
  const agentRoot = options.agentRoot ?? join(options.appRoot, "agent");
  const sandbox = codeSandbox(HostSandbox.environment({ cwd: options.appRoot }), {
    appRoot: options.appRoot,
  });
  const previousEveDev = process.env.EVE_DEV;
  const restoreEveDev = () => {
    if (previousEveDev === undefined) {
      delete process.env.EVE_DEV;
    } else {
      process.env.EVE_DEV = previousEveDev;
    }
  };
  process.env.EVE_DEV = "1";
  let watched: WatchedAgent;
  try {
    watched = await watchAgent(agentRoot, {
      appRoot: options.appRoot,
      developmentExtensions: options.developmentExtensions ?? defaultDevelopmentExtensions(),
      onError: options.onError,
      onNeedsBuild: options.onNeedsBuild,
      onReload: options.onReload,
      sandbox,
    });
  } catch (error) {
    restoreEveDev();
    throw error;
  }
  const restoreCapability = installInProcessLocalDevCapability({
    appRoot: options.appRoot,
    interactiveClient: true,
    withSuspendedSource: async (task) => {
      try {
        return await task();
      } finally {
        await watched.reload();
      }
    },
  });
  const sessions = new Set<EmbeddedSession>();
  return {
    watched,
    async createSession(): Promise<SessionHandle> {
      const session = await createSession(watched.agent, { identity: LOCAL_DEV_IDENTITY });
      sessions.add(session);
      return session;
    },
    async close(): Promise<void> {
      const open = [...sessions];
      sessions.clear();
      await Promise.allSettled(open.map((session) => session.close()));
      await watched.close();
      restoreCapability();
      restoreEveDev();
    },
  };
}

export function createInProcessDevelopmentServer(
  appRoot: string,
  options: DevelopmentServerOptions = {},
): DevelopmentServer {
  let watched: WatchedAgent | undefined;
  let httpServer: InProcessHttpServerHandle | undefined;

  return {
    async start(): Promise<DevelopmentServerHandle> {
      try {
        const dev = await startInProcessDev({
          appRoot,
          developmentExtensions: options.developmentExtensions,
        });
        watched = dev.watched;
        httpServer = await startInProcessHttpServer({
          agent: dev.watched.agent,
          host: options.host,
          port: options.port,
        });
        return {
          appRoot,
          kind: "started",
          url: httpServer.url,
        };
      } catch (error) {
        await httpServer?.close().catch(() => undefined);
        await watched?.close().catch(() => undefined);
        httpServer = undefined;
        watched = undefined;
        throw error;
      }
    },
    async close(): Promise<void> {
      await httpServer?.close();
      await watched?.close();
    },
  };
}
