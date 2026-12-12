import { requestUrl, RequestUrlParam } from "obsidian";
import { YamlSanitizer } from "../sanitizer";
import {
  CollectorAdapter,
  CveCounts,
  DiscoveredEnvironment,
  HostEndpointConfig,
  NormalizedStack,
  parseEnvironmentHostMap,
  suggestCleanHostSlug,
} from "../types";
import {
  computeRagStatus,
  computeStackStatus,
  ContainerSummaryInput,
  extractDescriptionFromLabels,
  uniqueSorted,
} from "./normalizer";

interface PortainerEndpointRaw {
  Id: number;
  Name: string;
  URL?: string;
  Status?: number; // 1 = Up, 2 = Down
}

interface PortainerStackRaw {
  Id: number;
  Name: string;
  EndpointId: number;
  Status?: number;
  UpdateDate?: number;
  CreationDate?: number;
}

interface PortainerStackFileRaw {
  StackFileContent?: string;
}

interface PortainerDockerContainerRaw {
  Id: string;
  Names?: string[];
  Image?: string;
  State?: string;
  Status?: string;
  Labels?: Record<string, string>;
  Ports?: Array<{
    IP?: string;
    PrivatePort: number;
    PublicPort?: number;
    Type: string;
  }>;
  Mounts?: Array<{
    Type: string;
    Source: string;
    Destination: string;
  }>;
  NetworkSettings?: {
    Networks?: Record<string, unknown>;
  };
}

export class PortainerCollector implements CollectorAdapter {
  public readonly manager = "portainer" as const;

  constructor(private sanitizer: YamlSanitizer) {}

  public async testConnection(config: HostEndpointConfig): Promise<boolean> {
    try {
      const baseUrl = this.normalizeBaseUrl(config.url);
      const status = await this.getJson(`${baseUrl}/api/status`, config.apiKey);
      return status !== null;
    } catch {
      return false;
    }
  }

  public async discoverEnvironments(
    config: HostEndpointConfig
  ): Promise<DiscoveredEnvironment[]> {
    const baseUrl = this.normalizeBaseUrl(config.url);
    const existingMap = parseEnvironmentHostMap(
      config.environmentHostMap,
      config.name
    );

    const endpoints = await this.getJson<PortainerEndpointRaw[]>(
      `${baseUrl}/api/endpoints`,
      config.apiKey
    );

    if (!Array.isArray(endpoints)) {
      return [];
    }

    return endpoints.map((ep) => {
      const idStr = String(ep.Id);
      const mappedHost = existingMap.get(idStr);
      const isEnabled =
        existingMap.size > 0 ? existingMap.has(idStr) : true;

      return {
        id: idStr,
        name: ep.Name || `Endpoint ${idStr}`,
        url: ep.URL,
        suggestedHost:
          mappedHost || suggestCleanHostSlug(ep.Name, idStr, config.name),
        enabled: isEnabled,
      };
    });
  }

  public async fetchStacks(
    config: HostEndpointConfig
  ): Promise<NormalizedStack[]> {
    const baseUrl = this.normalizeBaseUrl(config.url);
    const nowIso = new Date().toISOString();
    const hubIp = this.extractHostIp(baseUrl);

    let envHostMap = parseEnvironmentHostMap(
      config.environmentHostMap,
      config.name
    );

    // Zero-config fallback: if user left mapping empty, auto-discover endpoints & infer clean host slugs
    if (envHostMap.size === 0) {
      try {
        const discovered = await this.discoverEnvironments(config);
        envHostMap = new Map(
          discovered
            .filter((d) => d.enabled)
            .map((d) => [d.id, d.suggestedHost])
        );
      } catch {
        // Proceed without map
      }
    }

    const allStacks = await this.getJson<PortainerStackRaw[]>(
      `${baseUrl}/api/stacks`,
      config.apiKey
    );

    if (!Array.isArray(allStacks)) {
      return [];
    }

    const stacks =
      envHostMap.size > 0
        ? allStacks.filter((s) => envHostMap.has(String(s.EndpointId)))
        : allStacks;

    const containersByEndpoint = new Map<number, PortainerDockerContainerRaw[]>();
    const endpointIds = Array.from(new Set(stacks.map((s) => s.EndpointId)));

    for (const epId of endpointIds) {
      try {
        const containers = await this.getJson<PortainerDockerContainerRaw[]>(
          `${baseUrl}/api/endpoints/${epId}/docker/containers/json?all=1`,
          config.apiKey
        );
        containersByEndpoint.set(
          epId,
          Array.isArray(containers) ? containers : []
        );
      } catch {
        containersByEndpoint.set(epId, []);
      }
    }

    const results: NormalizedStack[] = [];

    for (const stack of stacks) {
      const targetHost =
        envHostMap.get(String(stack.EndpointId)) || config.name;

      let rawYaml = "";
      try {
        const fileRes = await this.getJson<PortainerStackFileRaw>(
          `${baseUrl}/api/stacks/${stack.Id}/file`,
          config.apiKey
        );
        rawYaml = fileRes?.StackFileContent || "";
      } catch {
        rawYaml = `# Unable to fetch StackFileContent for ${stack.Name}`;
      }

      const { sanitizedYaml, yamlHash } = this.sanitizer.sanitizeComposeYaml(
        rawYaml || "services: {}"
      );

      const endpointContainers =
        containersByEndpoint.get(stack.EndpointId) || [];
      const stackContainers = endpointContainers.filter(
        (c) =>
          c.Labels?.["com.docker.compose.project"]?.toLowerCase() ===
          stack.Name.toLowerCase()
      );

      const normalizedContainers: ContainerSummaryInput[] = stackContainers.map(
        (c) => {
          const ports = (c.Ports || [])
            .filter((p) => p.PublicPort)
            .map((p) => `${p.PublicPort}:${p.PrivatePort}/${p.Type}`);

          const bindMounts = (c.Mounts || [])
            .filter((m) => m.Type === "bind")
            .map((m) => `${m.Source}:${m.Destination}`);

          const networks = Object.keys(c.NetworkSettings?.Networks || {});

          return {
            name: c.Names?.[0]?.replace(/^\//, "") || c.Id.slice(0, 12),
            image: c.Image || "",
            state: c.State || "exited",
            health: this.parseHealthFromStatus(c.Status),
            restartCount24h: 0,
            pendingUpdate: false,
            ports,
            bindMounts,
            networks,
            labels: c.Labels,
          };
        }
      );

      const cveCounts: CveCounts = { critical: 0, high: 0, medium: 0, low: 0 };
      const containersTotal = normalizedContainers.length;
      const containersRunning = normalizedContainers.filter(
        (c) => c.state.toLowerCase() === "running"
      ).length;

      const status =
        containersTotal > 0
          ? computeStackStatus(normalizedContainers)
          : stack.Status === 1
          ? "running"
          : "exited";

      const ragStatus = computeRagStatus(status, 0, 0, cveCounts);

      const description =
        normalizedContainers
          .map((c) => extractDescriptionFromLabels(c.labels))
          .find((d) => d.length > 0) || "";

      const lastChangedTs = stack.UpdateDate || stack.CreationDate;
      const lastChanged = lastChangedTs
        ? new Date(lastChangedTs * 1000).toISOString()
        : nowIso;

      results.push({
        host: targetHost,
        hostIp:
          targetHost.toLowerCase() === config.name.toLowerCase()
            ? hubIp
            : undefined,
        manager: "portainer",
        managedBy: `portainer (${config.name} ep=${stack.EndpointId})`,
        stackName: stack.Name,
        description,
        status,
        ragStatus,
        containersTotal,
        containersRunning,
        restartCount24h: 0,
        pendingUpdates: 0,
        cveCounts,
        ports: uniqueSorted(normalizedContainers.flatMap((c) => c.ports || [])),
        bindMounts: uniqueSorted(
          normalizedContainers.flatMap((c) => c.bindMounts || [])
        ),
        networks: uniqueSorted(
          normalizedContainers.flatMap((c) => c.networks || [])
        ),
        hardwareDevices: [],
        diskMb: 0,
        sanitizedYaml,
        yamlHash,
        lastSynced: nowIso,
        lastChanged,
      });
    }

    return results;
  }

  private parseHealthFromStatus(statusStr?: string): string | undefined {
    if (!statusStr) return undefined;
    const match = statusStr.match(/\((healthy|unhealthy|starting)\)/i);
    return match ? match[1].toLowerCase() : undefined;
  }

  private async getJson<T = unknown>(url: string, apiKey?: string): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (apiKey) {
      headers["X-API-Key"] = apiKey;
    }

    const req: RequestUrlParam = {
      url,
      method: "GET",
      headers,
      throw: true,
    };

    const response = await requestUrl(req);
    return response.json as T;
  }

  private normalizeBaseUrl(rawUrl: string): string {
    return rawUrl.trim().replace(/\/+$/, "");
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