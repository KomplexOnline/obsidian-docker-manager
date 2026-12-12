import { requestUrl } from "obsidian";
import { YamlSanitizer } from "../sanitizer";
import {
  CollectorAdapter,
  CveCounts,
  HostEndpointConfig,
  NormalizedStack,
} from "../types";
import {
  computeRagStatus,
  computeStackStatus,
  ContainerSummaryInput,
  extractDescriptionFromLabels,
  uniqueSorted,
} from "./normalizer";

interface DockerContainerListItem {
  Id: string;
  Names?: string[];
  Image?: string;
  State?: string;
  Labels?: Record<string, string>;
}

interface DockerContainerInspect {
  Id: string;
  Name: string;
  Created: string;
  RestartCount: number;
  State: {
    Status: string;
    Running: boolean;
    Health?: {
      Status: string;
    };
  };
  Config: {
    Image: string;
    Env?: string[];
    Cmd?: string[] | null;
    Entrypoint?: string | string[] | null;
    Labels?: Record<string, string>;
    WorkingDir?: string;
  };
  HostConfig: {
    RestartPolicy?: {
      Name?: string;
      MaximumRetryCount?: number;
    };
    PortBindings?: Record<
      string,
      Array<{ HostIp?: string; HostPort?: string }> | null
    >;
    Binds?: string[];
    Devices?: Array<{
      PathOnHost: string;
      PathInContainer: string;
    }>;
    Privileged?: boolean;
  };
  NetworkSettings?: {
    Networks?: Record<string, unknown>;
  };
}

interface DockerSystemDf {
  Images?: Array<{ Size?: number }>;
  Containers?: Array<{ SizeRw?: number }>;
  Volumes?: Array<{ UsageData?: { Size?: number } }>;
}

interface NodeHttpResponse {
  statusCode?: number;
  setEncoding(encoding: string): void;
  on(event: "data", listener: (chunk: string) => void): void;
  on(event: "end", listener: () => void): void;
}

interface NodeHttpRequest {
  on(event: "error", listener: (err: Error) => void): void;
  end(): void;
}

interface NodeHttpModule {
  request(
    options: {
      socketPath: string;
      path: string;
      method: string;
      headers: Record<string, string>;
    },
    callback: (res: NodeHttpResponse) => void
  ): NodeHttpRequest;
}

interface ElectronDesktopWindow {
  require?: (id: string) => unknown;
  process?: {
    platform?: string;
  };
}

function getDesktopWindow(): ElectronDesktopWindow {
  return window as unknown as ElectronDesktopWindow;
}

function getNodeHttpModule(): NodeHttpModule {
  const desktopWin = getDesktopWindow();
  if (typeof desktopWin.require !== "function") {
    throw new Error("Node.js runtime is unavailable for local socket transport.");
  }
  return desktopWin.require("http") as NodeHttpModule;
}

function isWindowsDesktop(): boolean {
  const platform = getDesktopWindow().process?.platform;
  if (typeof platform === "string") {
    return platform === "win32";
  }
  return typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
}

export class DockerEngineCollector implements CollectorAdapter {
  public readonly manager = "standalone" as const;

  constructor(private sanitizer: YamlSanitizer) {}

  public async testConnection(config: HostEndpointConfig): Promise<boolean> {
    try {
      const info = await this.dockerGet(config, "/info");
      return Boolean(info && typeof info === "object");
    } catch {
      return false;
    }
  }

  public async fetchStacks(
    config: HostEndpointConfig
  ): Promise<NormalizedStack[]> {
    const nowIso = new Date().toISOString();
    const hostIp =
      config.transport === "http" ? this.extractHostIp(config.url) : "127.0.0.1";

    const rawContainers = await this.dockerGet(config, "/containers/json?all=1");
    if (!Array.isArray(rawContainers)) {
      return [];
    }
    const containers = rawContainers as DockerContainerListItem[];

    let hostDiskMb = 0;
    try {
      const rawDf = await this.dockerGet(config, "/system/df");
      const df = (rawDf && typeof rawDf === "object" ? rawDf : {}) as DockerSystemDf;
      const imgBytes = (df.Images || []).reduce(
        (sum, i) => sum + (i.Size || 0),
        0
      );
      hostDiskMb = Math.round(imgBytes / (1024 * 1024));
    } catch {
      hostDiskMb = 0;
    }

    const inspectedList: DockerContainerInspect[] = [];
    for (const item of containers) {
      if (!item || typeof item.Id !== "string") continue;
      try {
        const rawDetail = await this.dockerGet(
          config,
          `/containers/${encodeURIComponent(item.Id)}/json`
        );
        if (rawDetail && typeof rawDetail === "object") {
          inspectedList.push(rawDetail as DockerContainerInspect);
        }
      } catch {
        // Skip container if transient removal occurred mid-poll
      }
    }

    const stackGroups = new Map<string, DockerContainerInspect[]>();
    for (const detail of inspectedList) {
      const labels = detail.Config?.Labels || {};
      const cleanName = detail.Name.replace(/^\//, "");
      const groupName =
        labels["com.docker.compose.project"] || cleanName || detail.Id.slice(0, 12);

      const group = stackGroups.get(groupName) || [];
      group.push(detail);
      stackGroups.set(groupName, group);
    }

    const results: NormalizedStack[] = [];

    for (const [stackName, group] of stackGroups.entries()) {
      const composeServices: Record<string, Record<string, unknown>> = {};
      const allNetworks = new Set<string>();
      const normalizedContainers: ContainerSummaryInput[] = [];
      let latestCreated = "";

      for (const c of group) {
        const labels = c.Config?.Labels || {};
        const cleanName = c.Name.replace(/^\//, "");
        const serviceName =
          labels["com.docker.compose.service"] || cleanName || "app";

        if (c.Created && c.Created > latestCreated) {
          latestCreated = c.Created;
        }

        const ports: string[] = [];
        const portBindings = c.HostConfig?.PortBindings || {};
        for (const [containerPort, bindings] of Object.entries(portBindings)) {
          if (Array.isArray(bindings)) {
            for (const b of bindings) {
              const hostPrefix =
                b.HostIp && b.HostIp !== "0.0.0.0" && b.HostIp !== "::"
                  ? `${b.HostIp}:`
                  : "";
              if (b.HostPort) {
                ports.push(`${hostPrefix}${b.HostPort}:${containerPort}`);
              }
            }
          }
        }

        const bindMounts = (c.HostConfig?.Binds || []).filter(Boolean);
        const containerNetworks = Object.keys(
          c.NetworkSettings?.Networks || {}
        );
        containerNetworks.forEach((n) => allNetworks.add(n));

        const hardwareDevices = (c.HostConfig?.Devices || []).map((d) =>
          d.PathOnHost === d.PathInContainer
            ? d.PathOnHost
            : `${d.PathOnHost}:${d.PathInContainer}`
        );

        const serviceDef: Record<string, unknown> = {
          image: c.Config?.Image || "unknown",
          container_name: cleanName,
        };

        if (ports.length > 0) serviceDef.ports = ports;
        if (bindMounts.length > 0) serviceDef.volumes = bindMounts;
        if (c.Config?.Env && c.Config.Env.length > 0) {
          serviceDef.environment = c.Config.Env;
        }
        if (containerNetworks.length > 0) {
          serviceDef.networks = containerNetworks;
        }
        if (hardwareDevices.length > 0) {
          serviceDef.devices = hardwareDevices;
        }
        if (
          c.HostConfig?.RestartPolicy?.Name &&
          c.HostConfig.RestartPolicy.Name !== "no"
        ) {
          serviceDef.restart = c.HostConfig.RestartPolicy.Name;
        }
        if (c.HostConfig?.Privileged) {
          serviceDef.privileged = true;
        }

        composeServices[serviceName] = serviceDef;

        normalizedContainers.push({
          name: cleanName,
          image: c.Config?.Image || "",
          state: c.State?.Status || (c.State?.Running ? "running" : "exited"),
          health: c.State?.Health?.Status,
          restartCount24h: c.RestartCount || 0,
          pendingUpdate: false,
          ports,
          bindMounts,
          networks: containerNetworks,
          hardwareDevices,
          labels,
        });
      }

      const composeDoc: Record<string, unknown> = {
        services: composeServices,
      };
      if (allNetworks.size > 0) {
        const netObj: Record<string, unknown> = {};
        for (const net of allNetworks) {
          netObj[net] = { external: true };
        }
        composeDoc.networks = netObj;
      }

      const { sanitizedYaml, yamlHash } =
        this.sanitizer.sanitizeComposeYaml(composeDoc);

      const cveCounts: CveCounts = { critical: 0, high: 0, medium: 0, low: 0 };
      const containersTotal = normalizedContainers.length;
      const containersRunning = normalizedContainers.filter(
        (c) => c.state.toLowerCase() === "running"
      ).length;
      const restartCount24h = normalizedContainers.reduce(
        (sum, c) => sum + (c.restartCount24h ?? 0),
        0
      );

      const status = computeStackStatus(normalizedContainers);
      const ragStatus = computeRagStatus(status, restartCount24h, 0, cveCounts);

      const description =
        normalizedContainers
          .map((c) => extractDescriptionFromLabels(c.labels))
          .find((d) => d.length > 0) || "";

      results.push({
        host: config.name,
        hostIp,
        manager: "standalone",
        managedBy: `docker-engine (${config.name})`,
        stackName,
        description,
        status,
        ragStatus,
        containersTotal,
        containersRunning,
        restartCount24h,
        pendingUpdates: 0,
        cveCounts,
        ports: uniqueSorted(normalizedContainers.flatMap((c) => c.ports || [])),
        bindMounts: uniqueSorted(
          normalizedContainers.flatMap((c) => c.bindMounts || [])
        ),
        networks: uniqueSorted(Array.from(allNetworks)),
        hardwareDevices: uniqueSorted(
          normalizedContainers.flatMap((c) => c.hardwareDevices || [])
        ),
        diskMb: hostDiskMb,
        sanitizedYaml,
        yamlHash,
        lastSynced: nowIso,
        lastChanged: latestCreated || nowIso,
      });
    }

    return results;
  }

  private async dockerGet(
    config: HostEndpointConfig,
    apiPath: string
  ): Promise<unknown> {
    if (
      config.transport === "windows-pipe" ||
      config.transport === "unix-socket"
    ) {
      return this.socketGet(config.url, apiPath);
    }

    const baseUrl = config.url.trim().replace(/\/+$/, "");
    const headers: Record<string, string> = { Accept: "application/json" };
    if (config.apiKey) {
      headers["Authorization"] = `Bearer ${config.apiKey}`;
    }

    const response: { text: string } = await requestUrl({
      url: `${baseUrl}${apiPath}`,
      method: "GET",
      headers,
      throw: true,
    });
    const parsed: unknown = JSON.parse(response.text);
    return parsed;
  }

  private socketGet(socketPath: string, apiPath: string): Promise<unknown> {
    const normalizedSocket = isWindowsDesktop()
      ? socketPath.replace(/\//g, "\\")
      : socketPath;

    return new Promise<unknown>((resolve, reject) => {
      let nodeHttp: NodeHttpModule;
      try {
        nodeHttp = getNodeHttpModule();
      } catch (err: unknown) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const req = nodeHttp.request(
        {
          socketPath: normalizedSocket,
          path: apiPath,
          method: "GET",
          headers: {
            Accept: "application/json",
            Host: "docker",
          },
        },
        (res: NodeHttpResponse) => {
          let raw = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            raw += chunk;
          });
          res.on("end", () => {
            const statusCode = res.statusCode ?? 0;
            if (statusCode >= 400) {
              reject(new Error(`Docker socket HTTP ${statusCode}: ${raw}`));
              return;
            }
            try {
              const parsed: unknown = JSON.parse(raw);
              resolve(parsed);
            } catch (err: unknown) {
              reject(err instanceof Error ? err : new Error(String(err)));
            }
          });
        }
      );

      req.on("error", (err: Error) => {
        reject(err instanceof Error ? err : new Error(String(err)));
      });
      req.end();
    });
  }

  private extractHostIp(url: string): string | undefined {
    try {
      const parsed = new URL(url);
      return parsed.hostname || undefined;
    } catch {
      return undefined;
    }
  }
}