import { App, TFile, TFolder, normalizePath } from "obsidian";
import { YamlHistoryStore } from "../history/historyStore";
import { ManagerType, NormalizedStack } from "../types";

export interface SyncNoteResult {
  action: "created" | "updated" | "unchanged";
  filePath: string;
}

const MANAGER_PRIORITY: Record<ManagerType, number> = {
  dockhand: 3,
  portainer: 2,
  standalone: 1,
};

export function mergeCrossManagerStacks(
  observations: NormalizedStack[]
): NormalizedStack {
  if (observations.length === 1) {
    const single = observations[0];
    return {
      ...single,
      allManagers: [single.manager],
      allManagedBy: [single.managedBy],
      hasManagerConflict: false,
    };
  }

  const sorted = [...observations].sort(
    (a, b) => (MANAGER_PRIORITY[b.manager] ?? 0) - (MANAGER_PRIORITY[a.manager] ?? 0)
  );
  const primary = sorted[0];

  const allManagers = Array.from(new Set(sorted.map((o) => o.manager)));
  const allManagedBy = Array.from(new Set(sorted.map((o) => o.managedBy)));
  const distinctControlPlanes = allManagers.filter((m) => m !== "standalone");
  const hasManagerConflict = distinctControlPlanes.length > 1;

  const mergeLists = (selector: (s: NormalizedStack) => string[]): string[] =>
    Array.from(new Set(sorted.flatMap(selector))).sort();

  const description =
    sorted.find((o) => o.description && o.description.trim().length > 0)
      ?.description || primary.description;

  const ragWeight: Record<string, number> = { red: 3, amber: 2, green: 1 };
  const worstRag = sorted.reduce(
    (acc, cur) =>
      (ragWeight[cur.ragStatus] ?? 0) > (ragWeight[acc] ?? 0)
        ? cur.ragStatus
        : acc,
    primary.ragStatus
  );

  return {
    ...primary,
    description,
    ragStatus: worstRag,
    allManagers,
    allManagedBy,
    hasManagerConflict,
    containersTotal: Math.max(...sorted.map((o) => o.containersTotal)),
    containersRunning: Math.max(...sorted.map((o) => o.containersRunning)),
    restartCount24h: Math.max(...sorted.map((o) => o.restartCount24h)),
    pendingUpdates: Math.max(...sorted.map((o) => o.pendingUpdates)),
    updateSummaries: mergeLists((o) => o.updateSummaries || []),
    cveCounts: {
      critical: Math.max(...sorted.map((o) => o.cveCounts.critical)),
      high: Math.max(...sorted.map((o) => o.cveCounts.high)),
      medium: Math.max(...sorted.map((o) => o.cveCounts.medium)),
      low: Math.max(...sorted.map((o) => o.cveCounts.low)),
    },
    ports: mergeLists((o) => o.ports),
    bindMounts: mergeLists((o) => o.bindMounts),
    networks: mergeLists((o) => o.networks),
    hardwareDevices: mergeLists((o) => o.hardwareDevices),
    diskMb: Math.max(...sorted.map((o) => o.diskMb)),
  };
}

export class VaultSyncWriter {
  private static readonly AUTO_BOUNDARY = "<!-- AUTO-GENERATED -->";
  private historyStore: YamlHistoryStore;

  constructor(private app: App) {
    this.historyStore = new YamlHistoryStore(app);
  }

  public async syncStackNote(
    targetFolder: string,
    stack: NormalizedStack
  ): Promise<SyncNoteResult> {
    const safeHost = this.sanitizePathSegment(stack.host);
    const safeStack = this.sanitizePathSegment(stack.stackName);

    // Store server notes cleanly under `<targetFolder>/Servers/<Host>/<stack>.md`
    const serversRoot = normalizePath(`${targetFolder}/Servers`);
    const hostFolderPath = normalizePath(`${serversRoot}/${safeHost}`);
    const notePath = normalizePath(`${hostFolderPath}/${safeStack}.md`);

    await this.ensureFolderExists(targetFolder);
    await this.ensureFolderExists(serversRoot);
    await this.ensureFolderExists(hostFolderPath);

    const existingFile = this.app.vault.getAbstractFileByPath(notePath);

    if (!existingFile) {
      await this.historyStore.saveSnapshotIfNew(
        targetFolder,
        stack.host,
        stack.stackName,
        stack.yamlHash,
        stack.sanitizedYaml
      );

      const initialContent = this.buildNoteContent(stack, stack.lastSynced, "");
      await this.app.vault.create(notePath, initialContent);
      return { action: "created", filePath: notePath };
    }

    if (!(existingFile instanceof TFile)) {
      throw new Error(`Expected file at ${notePath}, found folder.`);
    }

    const currentRaw = await this.app.vault.read(existingFile);
    const existingCache = this.app.metadataCache.getFileCache(existingFile);
    const existingFm = existingCache?.frontmatter;

    const prevHash = existingFm?.yaml_hash as string | undefined;
    const prevStatus = existingFm?.status as string | undefined;
    const prevRag = existingFm?.rag_status as string | undefined;
    const prevPendingUpdates = existingFm?.pending_updates as number | undefined;
    const prevLastChanged =
      (existingFm?.last_changed as string | undefined) || stack.lastSynced;

    const yamlChanged = prevHash !== stack.yamlHash;
    const stateChanged =
      prevStatus !== stack.status ||
      prevRag !== stack.ragStatus ||
      prevPendingUpdates !== stack.pendingUpdates;

    const expectedYamlBlock = this.renderLockedYamlBlock(stack);
    const yamlTampered = !currentRaw.includes(expectedYamlBlock);

    if (!yamlChanged && !stateChanged && !yamlTampered) {
      return { action: "unchanged", filePath: notePath };
    }

    if (yamlChanged) {
      await this.historyStore.saveSnapshotIfNew(
        targetFolder,
        stack.host,
        stack.stackName,
        stack.yamlHash,
        stack.sanitizedYaml
      );
    }

    const effectiveLastChanged =
      yamlChanged || stateChanged ? stack.lastSynced : prevLastChanged;
    const preservedUserNotes = this.extractUserNotes(currentRaw);

    const updatedContent = this.buildNoteContent(
      stack,
      effectiveLastChanged,
      preservedUserNotes
    );

    await this.app.vault.modify(existingFile, updatedContent);
    return { action: "updated", filePath: notePath };
  }

  private buildNoteContent(
    stack: NormalizedStack,
    lastChanged: string,
    preservedUserNotes: string
  ): string {
    const frontmatterLines: string[] = [
      "---",
      "type: docker-stack",
      `host: ${this.yamlQuote(stack.host)}`,
      ...(stack.hostIp ? [`host_ip: ${this.yamlQuote(stack.hostIp)}`] : []),
      `manager: ${stack.manager}`,
      `managed_by: ${this.yamlQuote(stack.managedBy)}`,
      ...(stack.allManagers && stack.allManagers.length > 1
        ? [
            `all_managers: [${stack.allManagers.join(", ")}]`,
            `manager_conflict: ${Boolean(stack.hasManagerConflict)}`,
          ]
        : []),
      `stack_name: ${this.yamlQuote(stack.stackName)}`,
      `description: ${this.yamlQuote(stack.description)}`,
      `status: ${stack.status}`,
      `rag_status: ${stack.ragStatus}`,
      `containers_running: ${stack.containersRunning}`,
      `containers_total: ${stack.containersTotal}`,
      `restart_count_24h: ${stack.restartCount24h}`,
      `pending_updates: ${stack.pendingUpdates}`,
      ...(stack.updateSummaries && stack.updateSummaries.length > 0
        ? [
            `update_details: [${stack.updateSummaries
              .map((u) => this.yamlQuote(u))
              .join(", ")}]`,
          ]
        : []),
      `cve_critical: ${stack.cveCounts.critical}`,
      `cve_high: ${stack.cveCounts.high}`,
      `cve_medium: ${stack.cveCounts.medium}`,
      `cve_low: ${stack.cveCounts.low}`,
      `disk_mb: ${stack.diskMb}`,
      `ports: [${stack.ports.map((p) => this.yamlQuote(p)).join(", ")}]`,
      `bind_mounts: [${stack.bindMounts.map((m) => this.yamlQuote(m)).join(", ")}]`,
      `networks: [${stack.networks.map((n) => this.yamlQuote(n)).join(", ")}]`,
      `hardware_devices: [${stack.hardwareDevices
        .map((d) => this.yamlQuote(d))
        .join(", ")}]`,
      `yaml_hash: ${this.yamlQuote(stack.yamlHash)}`,
      `last_synced: ${this.yamlQuote(stack.lastSynced)}`,
      `last_changed: ${this.yamlQuote(lastChanged)}`,
      "---",
    ];

    const lockedYamlBlock = this.renderLockedYamlBlock(stack);

    const conflictBanner = stack.hasManagerConflict
      ? [
          `> [!warning] Multi-Manager Overlap Detected`,
          `> This stack was reported by multiple orchestrators (${(
            stack.allManagedBy || []
          ).join(" + ")}). Primary configuration sourced from **${
            stack.managedBy
          }**.`,
          "",
        ]
      : [];

    const updateBanner =
      stack.updateSummaries && stack.updateSummaries.length > 0
        ? [
            `> [!info] Pending Image Updates (WUD)`,
            ...stack.updateSummaries.map((u) => `> - \`${u}\``),
            "",
          ]
        : [];

    const bodySections: string[] = [
      ...frontmatterLines,
      "",
      `# ${stack.stackName} (${stack.host})`,
      "",
      ...(stack.description ? [`> ${stack.description}`, ""] : []),
      ...conflictBanner,
      ...updateBanner,
      lockedYamlBlock,
      "",
      VaultSyncWriter.AUTO_BOUNDARY,
      preservedUserNotes.trim().length > 0
        ? preservedUserNotes.trim()
        : "## Personal Runbook & Notes\n\n*Add custom troubleshooting steps, firewall rules, or backup reminders below this line. Content here is preserved across syncs.*",
      "",
    ];

    return bodySections.join("\n");
  }

  private renderLockedYamlBlock(stack: NormalizedStack): string {
    const headerComment = `# Managed by ${stack.managedBy} on ${stack.host} — Read-Only`;
    return [
      "```docker-yaml-readonly",
      headerComment,
      stack.sanitizedYaml.trim(),
      "```",
    ].join("\n");
  }

  private extractUserNotes(rawMarkdown: string): string {
    const idx = rawMarkdown.indexOf(VaultSyncWriter.AUTO_BOUNDARY);
    if (idx === -1) {
      return "";
    }
    return rawMarkdown.slice(idx + VaultSyncWriter.AUTO_BOUNDARY.length);
  }

  private sanitizePathSegment(segment: string): string {
    return segment.replace(/[<>:"/\\|?*]+/g, "-").trim() || "unnamed";
  }

  private yamlQuote(value: string): string {
    const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${escaped}"`;
  }

  private async ensureFolderExists(folderPath: string): Promise<void> {
    const parts = folderPath.split("/").filter(Boolean);
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const existing = this.app.vault.getAbstractFileByPath(current);
      if (!existing) {
        await this.app.vault.createFolder(current);
      } else if (!(existing instanceof TFolder)) {
        throw new Error(`Path conflict: ${current} exists and is not a folder.`);
      }
    }
  }
}