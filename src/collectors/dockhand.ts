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

interface DockhandEnvironmentRaw {
  id: string | number;
  name?: string;
  url?: string;
  host?: string;
}

interface DockhandStackRaw {
  id?: string | number;
  name: string;
  source?: string;
  location?: string;
  compose?: string;
  yaml?: string;
  content?: string;
  composeFile?: string;
  dockerCompose?: string;
  raw?: string;
  updatedAt?: string;
  lastModified?: string;
  containers?: Array<string | DockhandContainerRaw>;
}

interface DockhandContainerRaw {
  id?: string;
  Id?: string;
  name?: string;
  Names?: string[];
  image?: string;
  Image?: string;
  state?: string;
  State?: string;
  status?: string;
  Status?: string;
  health?: string;
  restartCount?: number;
  RestartCount?: number;
  updateAvailable?: boolean;
  hasUpdate?: boolean;
  vulnerabilities?: {
    critical?: number;
    high?: number;
    medium?: number;
    low?: number;
  };
  cves?: {
    critical?: number;
    high?: number;
    medium?: number;
    low?: number;
  };
  ports?: unknown[];
  mounts?: unknown[];
  networks?: unknown[] | Record<string, unknown>;
  devices?: unknown[];
  labels?: Record<string, string>;
  Labels?: Record<string, string>;
  stackName?: string;
}

export class DockhandCollector implements CollectorAdapter {
  public readonly manager = "dockhand" as const;

  constructor(private sanitizer: YamlSanitizer) {}

  public async testConnection(config: HostEndpointConfig): Promise<boolean> {
    const baseUrl = this.normalizeBaseUrl(config.url);
    const rawMap = config.environmentHostMap ?? config.dockhandEnvIds ?? "1";
    const envMap = parseEnvironmentHostMap(rawMap, config.name);
    const firstEnv = Array.from(envMap.keys())[0] ?? "1";

    try {
      const res = await this.getJson(
        `${baseUrl}/api/stacks?env=${encodeURIComponent(String(firstEnv))}`,
        config
      );
      return res !== null;
    } catch {
      return false;
    }
  }

  public async discoverEnvironments(
    config: HostEndpointConfig
  ): Promise<DiscoveredEnvironment[]> {
    const baseUrl = this.normalizeBaseUrl(config.url);
    const existingMap = parseEnvironmentHostMap(
      config.environmentHostMap ?? config.dockhandEnvIds,
      config.name
    );

    try {
      const payload = await this.getJson<
        | DockhandEnvironmentRaw[]
        | { environments?: DockhandEnvironmentRaw[]; data?: DockhandEnvironmentRaw[] }
      >(`${baseUrl}/api/environments`, config);

      const envs = Array.isArray(payload)
        ? payload
        : payload?.environments || payload?.data || [];

      if (envs.length > 0) {
        return envs.map((e) => {
          const idStr = String(e.id);
          const mappedHost = existingMap.get(idStr);
          // Default to enabling env 1 (local host) and disabling remote Hawser agents unless already mapped
          const isEnabled =
            existingMap.size > 0 ? existingMap.has(idStr) : idStr === "1";

          return {
            id: idStr,
            name: e.name || (idStr === "1" ? "Local Host" : `Environment ${idStr}`),
            url: e.url || e.host,
            suggestedHost:
              mappedHost || suggestCleanHostSlug(e.name, idStr, config.name),
            enabled: isEnabled,
          };
        });
      }
    } catch {
      // Fallback to single local environment 1
    }

    return [
      {
        id: "1",
        name: "Local Host",
        url: baseUrl,
        suggestedHost: existingMap.get("1") || config.name,
        enabled: true,
      },
    ];
  }

  public async fetchStacks(
    config: HostEndpointConfig
  ): Promise<NormalizedStack[]> {
    const baseUrl = this.normalizeBaseUrl(config.url);
    const nowIso = new Date().toISOString();
    const hubIp = this.extractHostIp(baseUrl);

    const rawMap = config.environmentHostMap ?? config.dockhandEnvIds ?? "1";
    const envHostMap = parseEnvironmentHostMap(rawMap, config.name);
    const envTargets = await this.resolveEnvironmentTargets(
      baseUrl,
      config,
      envHostMap
    );

    const results: NormalizedStack[] = [];

    for (const { envId, targetHost } of envTargets) {
      const envQuery = `env=${encodeURIComponent(String(envId))}`;

      const rawStacksPayload = await this.getJson<
        DockhandStackRaw[] | { stacks?: DockhandStackRaw[]; data?: DockhandStackRaw[] }
      >(`${baseUrl}/api/stacks?${envQuery}`, config);

      const stackList: DockhandStackRaw[] = Array.isArray(rawStacksPayload)
        ? rawStacksPayload
        : rawStacksPayload?.stacks || rawStacksPayload?.data || [];

      let allContainers: DockhandContainerRaw[] = [];
      try {
        const containersPayload = await this.getJson<
          | DockhandContainerRaw[]
          | { containers?: DockhandContainerRaw[]; data?: DockhandContainerRaw[] }
        >(`${baseUrl}/api/containers?${envQuery}`, config);
        allContainers = Array.isArray(containersPayload)
          ? containersPayload
          : containersPayload?.containers || containersPayload?.data || [];
      } catch {
        allContainers = [];
      }

      for (const rawStack of stackList) {
        const stackName = rawStack.name;
        if (!stackName) continue;

        let rawYaml = this.extractYamlFromObject(rawStack);

        if (!rawYaml) {
          rawYaml = await this.fetchStackYamlFromCandidates(
            baseUrl,
            rawStack,
            envQuery,
            config
          );
        }

        const { sanitizedYaml, yamlHash } = this.sanitizer.sanitizeComposeYaml(
          rawYaml || `# Unable to fetch raw YAML for stack ${stackName}\nservices: {}`
        );

        const stackContainerIds = new Set(
          (rawStack.containers || [])
            .filter((item): item is string => typeof item === "string")
            .map((id) => id.toLowerCase())
        );

        const embeddedObjects = (rawStack.containers || []).filter(
          (item): item is DockhandContainerRaw =>
            typeof item === "object" && item !== null
        );

        const matchedContainers =
          embeddedObjects.length > 0
            ? embeddedObjects
            : allContainers.filter((c) => {
                const cid = (c.id || c.Id || "").toLowerCase();
                if (cid && stackContainerIds.has(cid)) {
                  return true;
                }
                const labels = c.labels || c.Labels || {};
                const project =
                  c.stackName ||
                  labels["com.docker.compose.project"] ||
                  labels["com.dockhand.stack"];
                return project?.toLowerCase() === stackName.toLowerCase();
              });

        const normalizedContainers: ContainerSummaryInput[] =
          matchedContainers.map((c) => {
            const labels = c.labels || c.Labels || {};
            const vuln = c.vulnerabilities || c.cves || {};
            return {
              name:
                c.name ||
                (Array.isArray(c.Names) ? c.Names[0]?.replace(/^\//, "") : "") ||
                "container",
              image: c.image || c.Image || "",
              state: c.state || c.State || "running",
              health: c.health,
              restartCount24h: c.restartCount ?? c.RestartCount ?? 0,
              pendingUpdate: Boolean(c.updateAvailable ?? c.hasUpdate),
              cveCounts: {
                critical: vuln.critical ?? 0,
                high: vuln.high ?? 0,
                medium: vuln.medium ?? 0,
                low: vuln.low ?? 0,
              },
              ports: this.normalizePorts(c.ports),
              bindMounts: this.normalizeMounts(c.mounts),
              networks: this.normalizeNetworks(c.networks),
              hardwareDevices: this.normalizeDevices(c.devices),
              labels,
            };
          });

        const cveCounts: CveCounts = normalizedContainers.reduce(
          (acc, c) => ({
            critical: acc.critical + (c.cveCounts?.critical ?? 0),
            high: acc.high + (c.cveCounts?.high ?? 0),
            medium: acc.medium + (c.cveCounts?.medium ?? 0),
            low: acc.low + (c.cveCounts?.low ?? 0),
          }),
          { critical: 0, high: 0, medium: 0, low: 0 }
        );

        const containersTotal =
          normalizedContainers.length > 0
            ? normalizedContainers.length
            : stackContainerIds.size;
        const containersRunning = normalizedContainers.filter(
          (c) => c.state.toLowerCase() === "running"
        ).length;
        const restartCount24h = normalizedContainers.reduce(
          (sum, c) => sum + (c.restartCount24h ?? 0),
          0
        );
        const pendingUpdates = normalizedContainers.filter(
          (c) => c.pendingUpdate
        ).length;

        const status =
          normalizedContainers.length > 0
            ? computeStackStatus(normalizedContainers)
            : "running";
        const ragStatus = computeRagStatus(
          status,
          restartCount24h,
          pendingUpdates,
          cveCounts
        );

        const description =
          normalizedContainers
            .map((c) => extractDescriptionFromLabels(c.labels))
            .find((d) => d.length > 0) || "";

        results.push({
          host: targetHost,
          hostIp: String(envId) === "1" ? hubIp : undefined,
          manager: "dockhand",
          managedBy: `dockhand (${config.name} env=${envId})`,
          stackName,
          description,
          status,
          ragStatus,
          containersTotal,
          containersRunning,
          restartCount24h,
          pendingUpdates,
          cveCounts,
          ports: uniqueSorted(normalizedContainers.flatMap((c) => c.ports || [])),
          bindMounts: uniqueSorted(
            normalizedContainers.flatMap((c) => c.bindMounts || [])
          ),
          networks: uniqueSorted(
            normalizedContainers.flatMap((c) => c.networks || [])
          ),
          hardwareDevices: uniqueSorted(
            normalizedContainers.flatMap((c) => c.hardwareDevices || [])
          ),
          diskMb: 0,
          sanitizedYaml,
          yamlHash,
          lastSynced: nowIso,
          lastChanged: rawStack.updatedAt || rawStack.lastModified || nowIso,
        });
      }
    }

    return results;
  }

  private async resolveEnvironmentTargets(
    baseUrl: string,
    config: HostEndpointConfig,
    envHostMap: Map<string, string>
  ): Promise<Array<{ envId: string; targetHost: string }>> {
    if (envHostMap.size > 0) {
      return Array.from(envHostMap.entries()).map(([envId, targetHost]) => ({
        envId,
        targetHost,
      }));
    }

    const discovered = await this.discoverEnvironments(config);
    return discovered
      .filter((d) => d.enabled)
      .map((d) => ({ envId: d.id, targetHost: d.suggestedHost }));
  }

  private extractYamlFromObject(obj: unknown): string {
    if (!obj || typeof obj !== "object") return "";
    const rec = obj as Record<string, unknown>;
    const candidateKeys = [
      "compose",
      "yaml",
      "content",
      "composeFile",
      "dockerCompose",
      "raw",
      "fileContent",
    ];
    for (const key of candidateKeys) {
      const candidate = rec[key];
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        return candidate;
      }
    }
    if (rec.data && typeof rec.data === "object") {
      return this.extractYamlFromObject(rec.data);
    }
    return "";
  }

  private async fetchStackYamlFromCandidates(
    baseUrl: string,
    rawStack: DockhandStackRaw,
    envQuery: string,
    config: HostEndpointConfig
  ): Promise<string> {
    const stackIdentifier = encodeURIComponent(
      String(rawStack.id ?? rawStack.name)
    );
    const candidateUrls = [
      `${baseUrl}/api/stacks/${stackIdentifier}/compose?${envQuery}`,
      `${baseUrl}/api/stacks/${stackIdentifier}/file?${envQuery}`,
      `${baseUrl}/api/stacks/${stackIdentifier}/yaml?${envQuery}`,
      `${baseUrl}/api/stacks/${stackIdentifier}?${envQuery}`,
    ];

    for (const url of candidateUrls) {
      try {
        const res = await this.getRaw(url, config);
        const text = res.text.trim();
        if (!text) continue;

        if (text.startsWith("{")) {
          const parsed: unknown = JSON.parse(text);
          const extracted = this.extractYamlFromObject(parsed);
          if (extracted) return extracted;
        } else if (text.includes("services:") || text.includes("image:")) {
          return text;
        }
      } catch {
        // Try next candidate endpoint
      }
    }

    return "";
  }

  private normalizePorts(rawPorts?: unknown[]): string[] {
    if (!Array.isArray(rawPorts)) return [];
    const out: string[] = [];
    for (const p of rawPorts) {
      if (typeof p === "string") {
        out.push(p);
      } else if (p && typeof p === "object") {
        const obj = p as Record<string, unknown>;
        const pub = obj.PublicPort ?? obj.public ?? obj.hostPort ?? obj.HostPort;
        const priv = obj.PrivatePort ?? obj.private ?? obj.containerPort ?? obj.ContainerPort;
        const proto = obj.Type ?? obj.protocol ?? "tcp";
        if (pub && priv) {
          out.push(`${String(pub)}:${String(priv)}/${String(proto)}`);
        } else if (priv) {
          out.push(`${String(priv)}/${String(proto)}`);
        }
      }
    }
    return out;
  }

  private normalizeMounts(rawMounts?: unknown[]): string[] {
    if (!Array.isArray(rawMounts)) return [];
    const out: string[] = [];
    for (const m of rawMounts) {
      if (typeof m === "string") {
        out.push(m);
      } else if (m && typeof m === "object") {
        const obj = m as Record<string, unknown>;
        const src = obj.Source ?? obj.source ?? obj.hostPath;
        const dst = obj.Destination ?? obj.destination ?? obj.containerPath ?? obj.target;
        if (src && dst) {
          out.push(`${String(src)}:${String(dst)}`);
        } else if (dst) {
          out.push(String(dst));
        }
      }
    }
    return out;
  }

  private normalizeNetworks(rawNetworks?: unknown[] | Record<string, unknown>): string[] {
    if (!rawNetworks) return [];
    if (Array.isArray(rawNetworks)) {
      return rawNetworks
        .map((n) => {
          if (typeof n === "string") return n;
          if (n && typeof n === "object") {
            const obj = n as Record<string, unknown>;
            return String(obj.name ?? obj.Name ?? obj.network ?? "");
          }
          return "";
        })
        .filter(Boolean);
    }
    if (typeof rawNetworks === "object") {
      return Object.keys(rawNetworks);
    }
    return [];
  }

  private normalizeDevices(rawDevices?: unknown[]): string[] {
    if (!Array.isArray(rawDevices)) return [];
    const out: string[] = [];
    for (const d of rawDevices) {
      if (typeof d === "string") {
        out.push(d);
      } else if (d && typeof d === "object") {
        const obj = d as Record<string, unknown>;
        const hostPath = obj.PathOnHost ?? obj.host ?? obj.source;
        const contPath = obj.PathInContainer ?? obj.container ?? obj.target;
        if (hostPath && contPath && hostPath !== contPath) {
          out.push(`${String(hostPath)}:${String(contPath)}`);
        } else if (hostPath) {
          out.push(String(hostPath));
        }
      }
    }
    return out;
  }

  private async getRaw(url: string, config: HostEndpointConfig) {
    const headers: Record<string, string> = {
      Accept: "application/json, text/plain, */*",
    };
    if (config.apiKey) {
      headers["Authorization"] = `Bearer ${config.apiKey}`;
      headers["X-API-Key"] = config.apiKey;
    }
    if (config.sessionCookie) {
      headers["Cookie"] = config.sessionCookie;
    }

    const req: RequestUrlParam = {
      url,
      method: "GET",
      headers,
      throw: true,
    };

    return requestUrl(req);
  }

  private async getJson<T = unknown>(
    url: string,
    config: HostEndpointConfig
  ): Promise<T> {
    const response = await this.getRaw(url, config);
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