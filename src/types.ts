export type ManagerType = "dockhand" | "portainer" | "standalone";
export type TransportType = "http" | "unix-socket" | "windows-pipe" | "mtls" | "ssh";
export type StackStatus = "running" | "partial" | "exited" | "degraded";
export type RagStatus = "green" | "amber" | "red";

export const FREE_TIER_MAX_HOSTS = 2;

export interface DiscoveredEnvironment {
  id: string;
  name: string;
  url?: string;
  suggestedHost: string;
  enabled: boolean;
}

export interface HostEndpointConfig {
  id: string;
  name: string;
  manager: ManagerType;
  transport: TransportType;
  url: string;
  apiKey?: string;
  sessionCookie?: string;
  discoveredEnvironments?: DiscoveredEnvironment[];
  environmentHostMap?: string;
  /** @deprecated Migrated automatically to environmentHostMap */
  dockhandEnvIds?: string;
  wudEnabled?: boolean;
  wudUrl?: string;
  wudToken?: string;
  enabled: boolean;
}

export interface CveCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
}

export interface NormalizedStack {
  host: string;
  hostIp?: string;
  manager: ManagerType;
  managedBy: string;
  allManagers?: ManagerType[];
  allManagedBy?: string[];
  hasManagerConflict?: boolean;
  stackName: string;
  description: string;
  status: StackStatus;
  ragStatus: RagStatus;
  containersTotal: number;
  containersRunning: number;
  restartCount24h: number;
  pendingUpdates: number;
  updateSummaries?: string[];
  cveCounts: CveCounts;
  ports: string[];
  bindMounts: string[];
  networks: string[];
  hardwareDevices: string[];
  diskMb: number;
  sanitizedYaml: string;
  yamlHash: string;
  lastSynced: string;
  lastChanged: string;
}

export interface HostStorageReport {
  host: string;
  manager: ManagerType;
  managedBy: string;
  reachable: boolean;
  dockerVersion?: string;
  osName?: string;
  cpuCount?: number;
  memoryGb?: number;
  imagesTotalMb: number;
  imagesReclaimableMb: number;
  imagesCount: number;
  unusedImagesCount: number;
  containersTotalMb: number;
  containersReclaimableMb: number;
  volumesTotalMb: number;
  volumesReclaimableMb: number;
  volumesCount: number;
  buildCacheTotalMb: number;
  buildCacheReclaimableMb: number;
  totalDiskGb: number;
  reclaimableGb: number;
  storageRag: RagStatus;
  lastAudited: string;
}

export interface PluginSettings {
  targetFolder: string;
  pollIntervalMinutes: number;
  customSecretPatterns: string[];
  endpoints: HostEndpointConfig[];
  storageBloatThresholdGb?: number;
  proLicenseKey?: string;
  proLicenseActivated?: boolean;
  proActivationId?: string;
  proLastValidatedAt?: string;
  proLicenseExpiresAt?: string | null;
  proCustomerEmail?: string;
}

export const DEFAULT_SETTINGS: PluginSettings = {
  targetFolder: "Docker",
  pollIntervalMinutes: 15,
  customSecretPatterns: [],
  endpoints: [],
  storageBloatThresholdGb: 5,
  proLicenseKey: "",
  proLicenseActivated: false,
  proActivationId: "",
  proLastValidatedAt: "",
  proLicenseExpiresAt: null,
  proCustomerEmail: "",
};

export interface CollectorAdapter {
  readonly manager: ManagerType;
  testConnection(config: HostEndpointConfig): Promise<boolean>;
  fetchStacks(config: HostEndpointConfig): Promise<NormalizedStack[]>;
  discoverEnvironments?(
    config: HostEndpointConfig
  ): Promise<DiscoveredEnvironment[]>;
}

export function parseEnvironmentHostMap(
  rawMap: string | undefined,
  defaultHostName: string
): Map<string, string> {
  const map = new Map<string, string>();
  if (!rawMap || !rawMap.trim()) {
    return map;
  }

  for (const entry of rawMap.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;

    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0) {
      const envId = trimmed.slice(0, eqIdx).trim();
      const targetHost = trimmed.slice(eqIdx + 1).trim();
      if (envId && targetHost) {
        map.set(envId, targetHost);
      }
    } else {
      map.set(trimmed, defaultHostName);
    }
  }

  return map;
}

export function serializeEnvironmentHostMap(
  envs: DiscoveredEnvironment[]
): string {
  return envs
    .filter((e) => e.enabled && e.suggestedHost.trim().length > 0)
    .map((e) => `${e.id}=${e.suggestedHost.trim()}`)
    .join(", ");
}

export function suggestCleanHostSlug(
  rawEnvName: string | undefined,
  envId: string,
  defaultHostName: string
): string {
  const cleaned = (rawEnvName || "").trim();
  if (!cleaned || cleaned.toLowerCase() === "local" || cleaned === "1") {
    return defaultHostName;
  }
  const primarySegment = cleaned.split(/[-_\s]+/)[0]?.trim();
  if (primarySegment && primarySegment.length >= 2) {
    return primarySegment.charAt(0).toUpperCase() + primarySegment.slice(1);
  }
  return cleaned || `${defaultHostName}-env${envId}`;
}