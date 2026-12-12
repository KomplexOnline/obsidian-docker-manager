import { Notice, Plugin, TFile } from "obsidian";
import { FleetHygieneAuditor } from "./audit/fleetHygieneAuditor";
import { BaseTemplatesGenerator } from "./bases/baseTemplatesGenerator";
import { DockhandCollector } from "./collectors/dockhand";
import { DockerEngineCollector } from "./collectors/dockerEngine";
import { HostStorageAuditor } from "./collectors/hostStorageAuditor";
import { PortainerCollector } from "./collectors/portainer";
import { WudEnricher } from "./collectors/wudEnricher";
import { YamlHistoryStore } from "./history/historyStore";
import { PolarLicenseManager } from "./licensing/licenseManager";
import { YamlSanitizer } from "./sanitizer";
import { DockerFleetSettingTab } from "./settings";
import { VaultSyncWriter, mergeCrossManagerStacks } from "./sync/vaultWriter";
import { TopologyGenerator } from "./topology/topologyGenerator";
import {
  DEFAULT_SETTINGS,
  FREE_TIER_MAX_HOSTS,
  HostEndpointConfig,
  NormalizedStack,
  PluginSettings,
} from "./types";
import { DockerCardStyler } from "./ui/cardStyler";
import { YamlDiffModal } from "./ui/diffModal";
import { renderReadonlyDockerYaml } from "./ui/readonlyBlock";

export default class DockerFleetPlugin extends Plugin {
  public settings: PluginSettings = DEFAULT_SETTINGS;
  public licenseManager!: PolarLicenseManager;
  private pollIntervalId: number | null = null;
  private isSyncing = false;
  private cardStyler: DockerCardStyler | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();

    this.licenseManager = new PolarLicenseManager(
      this.app,
      () => this.settings,
      () => this.saveSettings()
    );

    this.cardStyler = new DockerCardStyler(this.app, () =>
      this.licenseManager.isProActive()
    );
    this.cardStyler.start();

    this.registerMarkdownCodeBlockProcessor(
      "docker-yaml-readonly",
      (source, el, ctx) => {
        renderReadonlyDockerYaml(
          source,
          el,
          ctx,
          (sourcePath, currentYamlBody) => {
            void this.openHistoryForFilePath(sourcePath, currentYamlBody);
          }
        );
      }
    );

    this.addRibbonIcon("container", "Sync Docker Fleet Now", async () => {
      await this.syncAllEndpoints(true);
    });

    this.addCommand({
      id: "sync-docker-fleet-now",
      name: "Sync all Docker hosts now",
      callback: async () => {
        await this.syncAllEndpoints(true);
      },
    });

    this.addCommand({
      id: "audit-docker-fleet-hygiene",
      name: "Audit Duplicate Stacks, Config Drift & Orphans (Pro)",
      callback: async () => {
        await this.auditFleetHygieneCommand();
      },
    });

    this.addCommand({
      id: "audit-docker-host-storage",
      name: "Audit Host Storage & Reclaimable Disk Bloat (Pro)",
      callback: async () => {
        await this.auditHostStorageCommand();
      },
    });

    this.addCommand({
      id: "generate-docker-bases-dashboards",
      name: "Generate / Reset Pre-Built Bases Dashboards",
      callback: async () => {
        const baseGen = new BaseTemplatesGenerator(this.app);
        const res = await baseGen.generateAllDashboards(
          this.settings.targetFolder,
          true
        );
        const migratedSuffix =
          res.migratedNotes > 0
            ? ` (migrated ${res.migratedNotes} note(s) to ${res.serversFolder})`
            : "";
        new Notice(
          `Generated ${res.createdFiles.length} dashboard(s) in ${res.dashboardsFolder}${migratedSuffix}.`
        );
      },
    });

    this.addCommand({
      id: "generate-docker-fleet-topology",
      name: "Generate Fleet Network & Service Topology (Pro)",
      callback: async () => {
        await this.generateTopologyCommand();
      },
    });

    this.addCommand({
      id: "open-docker-yaml-history-diff",
      name: "View YAML history & diff for active stack",
      checkCallback: (checking: boolean) => {
        const activeFile = this.app.workspace.getActiveFile();
        if (!activeFile) return false;
        const fm = this.app.metadataCache.getFileCache(activeFile)?.frontmatter;
        if (fm?.type !== "docker-stack") return false;

        if (!checking) {
          void this.openHistoryForFilePath(activeFile.path);
        }
        return true;
      },
    });

    this.addSettingTab(new DockerFleetSettingTab(this.app, this));

    this.app.workspace.onLayoutReady(() => {
      this.restartPollingTimer();
      if (this.settings.proLicenseKey) {
        const lastMs = Date.parse(this.settings.proLastValidatedAt || "");
        if (Number.isNaN(lastMs) || Date.now() - lastMs > 24 * 60 * 60 * 1000) {
          void this.licenseManager.validateLicense();
        }
      }
    });
  }

  onunload(): void {
    if (this.pollIntervalId !== null) {
      window.clearInterval(this.pollIntervalId);
      this.pollIntervalId = null;
    }
    if (this.cardStyler) {
      this.cardStyler.stop();
      this.cardStyler = null;
    }
  }

  async loadSettings(): Promise<void> {
    const loaded = await this.loadData();
    this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded);
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  public restartPollingTimer(): void {
    if (this.pollIntervalId !== null) {
      window.clearInterval(this.pollIntervalId);
      this.pollIntervalId = null;
    }

    const minutes = this.settings.pollIntervalMinutes;
    if (minutes > 0) {
      const ms = minutes * 60 * 1000;
      this.pollIntervalId = window.setInterval(() => {
        void this.syncAllEndpoints(false);
      }, ms);
      this.registerInterval(this.pollIntervalId);
    }
  }

  public async testEndpointConnection(
    endpoint: HostEndpointConfig
  ): Promise<boolean> {
    const sanitizer = new YamlSanitizer(this.settings.customSecretPatterns);
    const collector = this.getCollectorFor(endpoint, sanitizer);
    return collector.testConnection(endpoint);
  }

  public async auditFleetHygieneCommand(): Promise<void> {
    if (!this.licenseManager.isProActive()) {
      new Notice(
        "Duplicate Stack, Drift & Orphan Auditing is a Pro feature. Activate your Polar.sh license in Settings → Docker Fleet & Config Manager."
      );
      return;
    }

    const auditor = new FleetHygieneAuditor(this.app);
    const summary = await auditor.runHygieneAudit(this.settings.targetFolder);

    new Notice(
      `Hygiene audit complete: ${summary.duplicateGroups.length} duplicate service(s) (${summary.driftedGroupsCount} drifted), ${summary.orphanStacks.length} orphan(s).`
    );

    const reportFile = this.app.vault.getAbstractFileByPath(summary.reportPath);
    if (reportFile instanceof TFile) {
      await this.app.workspace.getLeaf(false).openFile(reportFile);
    }
  }

  public async auditHostStorageCommand(): Promise<void> {
    if (!this.licenseManager.isProActive()) {
      new Notice(
        "Host Storage & Disk Bloat Auditing is a Pro feature. Activate your Polar.sh license in Settings → Docker Fleet & Config Manager."
      );
      return;
    }

    const activeEndpoints = this.settings.endpoints.filter((e) => e.enabled);
    if (activeEndpoints.length === 0) {
      new Notice("No enabled Docker endpoints configured.");
      return;
    }

    new Notice("Auditing /system/df storage across Docker hosts...");
    const auditor = new HostStorageAuditor(this.app);
    const reports = await auditor.auditAndWriteStorageReports(
      this.settings.targetFolder,
      activeEndpoints,
      this.settings.storageBloatThresholdGb ?? 5
    );

    const totalReclaimable = reports.reduce(
      (sum, r) => sum + r.reclaimableGb,
      0
    );
    new Notice(
      `Storage audit complete across ${reports.length} host(s) (${totalReclaimable.toFixed(2)} GB reclaimable).`
    );

    const summaryPath = `${this.settings.targetFolder}/Dashboards/Host-Storage-Audit.md`;
    const summaryFile = this.app.vault.getAbstractFileByPath(summaryPath);
    if (summaryFile instanceof TFile) {
      await this.app.workspace.getLeaf(false).openFile(summaryFile);
    }
  }

  public async generateTopologyCommand(): Promise<void> {
    if (!this.licenseManager.isProActive()) {
      new Notice(
        "Fleet Network & Service Topology is a Pro feature. Activate your Polar.sh license in Settings → Docker Fleet & Config Manager."
      );
      return;
    }

    const generator = new TopologyGenerator(this.app);
    const result = await generator.generateFleetTopology(
      this.settings.targetFolder
    );

    new Notice(
      `Generated fleet topology (${result.stackCount} stacks, ${result.edgeCount} network/replica links).`
    );

    const canvasFile = this.app.vault.getAbstractFileByPath(result.canvasPath);
    if (canvasFile instanceof TFile) {
      await this.app.workspace.getLeaf(false).openFile(canvasFile);
    }
  }

  public async openHistoryForFilePath(
    filePath: string,
    providedYamlBody?: string
  ): Promise<void> {
    const abstractFile = this.app.vault.getAbstractFileByPath(filePath);
    if (!(abstractFile instanceof TFile)) {
      new Notice("Could not locate stack note file.");
      return;
    }

    const fm = this.app.metadataCache.getFileCache(abstractFile)?.frontmatter;
    const host = String(fm?.host || abstractFile.parent?.name || "unknown");
    const stackName = String(fm?.stack_name || abstractFile.basename);

    let currentYaml = providedYamlBody;
    if (currentYaml === undefined) {
      const content = await this.app.vault.read(abstractFile);
      const match = content.match(
        /```docker-yaml-readonly\r?\n([\s\S]*?)\r?\n```/
      );
      if (match) {
        const lines = match[1].split(/\r?\n/);
        currentYaml =
          lines.length > 0 && lines[0].startsWith("# Managed by ")
            ? lines.slice(1).join("\n")
            : lines.join("\n");
      } else {
        currentYaml = "";
      }
    }

    const historyStore = new YamlHistoryStore(this.app);
    new YamlDiffModal(
      this.app,
      historyStore,
      this.settings.targetFolder,
      host,
      stackName,
      currentYaml
    ).open();
  }

  public async syncAllEndpoints(showNotices: boolean): Promise<void> {
    if (this.isSyncing) {
      if (showNotices) {
        new Notice("Docker fleet sync is already in progress...");
      }
      return;
    }

    const isPro = this.licenseManager.isProActive();
    const enabledEndpoints = this.settings.endpoints.filter((e) => e.enabled);
    if (enabledEndpoints.length === 0) {
      if (showNotices) {
        new Notice(
          "No enabled Docker endpoints configured. Add one in Settings → Docker Fleet & Config Manager."
        );
      }
      return;
    }

    const activeEndpoints = isPro
      ? enabledEndpoints
      : enabledEndpoints.slice(0, FREE_TIER_MAX_HOSTS);

    if (!isPro && enabledEndpoints.length > FREE_TIER_MAX_HOSTS && showNotices) {
      new Notice(
        `Free tier supports up to ${FREE_TIER_MAX_HOSTS} hosts (syncing first ${FREE_TIER_MAX_HOSTS} of ${enabledEndpoints.length}). Upgrade to Pro for unlimited hosts.`
      );
    }

    this.isSyncing = true;
    if (showNotices) {
      new Notice(`Syncing ${activeEndpoints.length} Docker host(s)...`);
    }

    const sanitizer = new YamlSanitizer(this.settings.customSecretPatterns);
    const writer = new VaultSyncWriter(this.app);
    const wudEnricher = new WudEnricher();
    const baseGen = new BaseTemplatesGenerator(this.app);

    let created = 0;
    let updated = 0;
    let unchanged = 0;
    let failedHosts = 0;

    try {
      await baseGen.generateAllDashboards(this.settings.targetFolder, false);

      const allObservations: NormalizedStack[] = [];

      for (const endpoint of activeEndpoints) {
        try {
          const collector = this.getCollectorFor(endpoint, sanitizer);
          const rawStacks = await collector.fetchStacks(endpoint);
          const enrichedStacks = await wudEnricher.enrichStacksForEndpoint(
            endpoint,
            rawStacks
          );
          allObservations.push(...enrichedStacks);
        } catch (err) {
          failedHosts++;
          console.error(
            `[Docker Fleet Manager] Failed syncing host "${endpoint.name}":`,
            err
          );
        }
      }

      const groupedByHostAndStack = new Map<string, NormalizedStack[]>();
      for (const obs of allObservations) {
        const key = `${obs.host.trim().toLowerCase()}::${obs.stackName.trim().toLowerCase()}`;
        const list = groupedByHostAndStack.get(key) || [];
        list.push(obs);
        groupedByHostAndStack.set(key, list);
      }

      const allowedHosts = new Set<string>();
      for (const group of groupedByHostAndStack.values()) {
        const mergedStack = mergeCrossManagerStacks(group);
        const hostKey = mergedStack.host.trim().toLowerCase();

        if (!isPro) {
          if (
            !allowedHosts.has(hostKey) &&
            allowedHosts.size >= FREE_TIER_MAX_HOSTS
          ) {
            continue;
          }
          allowedHosts.add(hostKey);
        }

        const res = await writer.syncStackNote(
          this.settings.targetFolder,
          mergedStack
        );
        if (res.action === "created") created++;
        else if (res.action === "updated") updated++;
        else unchanged++;
      }

      if (isPro) {
        if (created > 0 || updated > 0) {
          const topology = new TopologyGenerator(this.app);
          await topology.generateFleetTopology(this.settings.targetFolder);
        }
        const storageAuditor = new HostStorageAuditor(this.app);
        await storageAuditor.auditAndWriteStorageReports(
          this.settings.targetFolder,
          activeEndpoints,
          this.settings.storageBloatThresholdGb ?? 5
        );
        const hygieneAuditor = new FleetHygieneAuditor(this.app);
        await hygieneAuditor.runHygieneAudit(this.settings.targetFolder);
      }

      if (showNotices || failedHosts > 0) {
        const failSuffix =
          failedHosts > 0 ? ` (${failedHosts} host(s) unreachable)` : "";
        new Notice(
          `Docker sync complete: ${created} created, ${updated} updated, ${unchanged} unchanged.${failSuffix}`
        );
      }
    } finally {
      this.isSyncing = false;
    }
  }

  private getCollectorFor(
    endpoint: HostEndpointConfig,
    sanitizer: YamlSanitizer
  ) {
    switch (endpoint.manager) {
      case "dockhand":
        return new DockhandCollector(sanitizer);
      case "portainer":
        return new PortainerCollector(sanitizer);
      case "standalone":
      default:
        return new DockerEngineCollector(sanitizer);
    }
  }
}