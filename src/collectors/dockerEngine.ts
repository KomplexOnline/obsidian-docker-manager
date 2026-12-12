import * as http from "http";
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

export class DockerEngineCollector implements CollectorAdapter {
  public readonly manager = "standalone" as const;

  constructor(private sanitizer: YamlSanitizer) {}

  public async testConnection(config: HostEndpointConfig): Promise<boolean> {
    try {
      const info = await this.dockerGet<{ ID?: string }>(config, "/info");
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

    const containers = await this.dockerGet<DockerContainerListItem[]>(
      config,
      "/containers/json?all=1"
    );

    if (!Array.isArray(containers)) {
      return [];
    }

    let hostDiskMb = 0;
    try {
      const df = await this.dockerGet<DockerSystemDf>(config, "/system/df");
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
      try {
        const detail = await this.dockerGet<DockerContainerInspect>(
          config,
          `/containers/${encodeURIComponent(item.Id)}/json`
        );
        inspectedList.push(detail);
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

  private async dockerGet<T = unknown>(
    config: HostEndpointConfig,
    apiPath: string
  ): Promise<T> {
    if (
      config.transport === "windows-pipe" ||
      config.transport === "unix-socket"
    ) {
      return this.socketGet<T>(config.url, apiPath);
    }

    const baseUrl = config.url.trim().replace(/\/+$/, "");
    const headers: Record<string, string> = { Accept: "application/json" };
    if (config.apiKey) {
      headers["Authorization"] = `Bearer ${config.apiKey}`;
    }

    const response = await requestUrl({
      url: `${baseUrl}${apiPath}`,
      method: "GET",
      headers,
      throw: true,
    });
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- Obsidian RequestUrlResponse.json is typed as any
    const payload: unknown = response.json;
    return payload as T;
  }

  private socketGet<T = unknown>(socketPath: string, apiPath: string): Promise<T> {
    const normalizedSocket =
      process.platform === "win32"
        ? socketPath.replace(/\//g, "\\")
        : socketPath;

    return new Promise<T>((resolve, reject) => {
      const options: http.RequestOptions = {
        socketPath: normalizedSocket,
        path: apiPath,
        method: "GET",
        headers: {
          Accept: "application/json",
          Host: "docker",
        },
      };

      /* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- Node http types resolve as any in strict lint environment */
      const req = http.request(options, (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          raw += chunk;
        });
        res.on("end", () => {
          const statusCode = Number(res.statusCode ?? 0);
          if (statusCode >= 400) {
            reject(new Error(`Docker socket HTTP ${statusCode}: ${raw}`));
            return;
          }
          try {
            const parsed: unknown = JSON.parse(raw);
            resolve(parsed as T);
          } catch (err: unknown) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      });

      req.on("error", (err: unknown) => {
        reject(err instanceof Error ? err : new Error(String(err)));
      });
      req.end();
      /* eslint-enable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- End Node http suppression */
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