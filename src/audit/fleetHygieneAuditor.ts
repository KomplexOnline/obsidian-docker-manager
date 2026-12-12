import { App, TFile, TFolder, normalizePath } from "obsidian";

interface AuditedStackItem {
  file: TFile;
  host: string;
  stackName: string;
  normalizedName: string;
  status: string;
  ragStatus: string;
  manager: string;
  managedBy: string;
  managerConflict: boolean;
  allManagedBy: string[];
  yamlHash: string;
  ports: string[];
  bindMounts: string[];
  isOrphan: boolean;
}

export interface DuplicateGroupSummary {
  stackName: string;
  hosts: string[];
  hasYamlDrift: boolean;
  items: AuditedStackItem[];
}

export interface FleetHygieneSummary {
  totalStacksScanned: number;
  duplicateGroups: DuplicateGroupSummary[];
  driftedGroupsCount: number;
  managerConflicts: AuditedStackItem[];
  orphanStacks: AuditedStackItem[];
  reportPath: string;
  basePath: string;
}

export class FleetHygieneAuditor {
  constructor(private app: App) {}

  /**
   * Scans synced stack notes under `<targetFolder>/Servers/`, updates frontmatter
   * hygiene flags (`is_duplicate`, `yaml_drifted`, `is_orphan`), and generates
   * `Docker/Dashboards/Fleet-Hygiene-Audit.md` + `Fleet-Hygiene.base`.
   */
  public async runHygieneAudit(
    targetFolder: string
  ): Promise<FleetHygieneSummary> {
    const cleanRoot = normalizePath(targetFolder || "Docker");
    const serversRoot = normalizePath(`${cleanRoot}/Servers`);
    const dashboardsRoot = normalizePath(`${cleanRoot}/Dashboards`);

    await this.ensureFolderExists(cleanRoot);
    await this.ensureFolderExists(serversRoot);
    await this.ensureFolderExists(dashboardsRoot);

    const stacks = this.collectSyncedStacks(serversRoot);

    // 1. Group by normalized stack name to detect cross-host duplicates & config drift
    const byNormalizedName = new Map<string, AuditedStackItem[]>();
    for (const s of stacks) {
      const list = byNormalizedName.get(s.normalizedName) || [];
      list.push(s);
      byNormalizedName.set(s.normalizedName, list);
    }

    const duplicateGroups: DuplicateGroupSummary[] = [];
    const duplicateHostsByKey = new Map<string, { hosts: string[]; drifted: boolean }>();

    for (const [, group] of byNormalizedName.entries()) {
      const distinctHosts = Array.from(new Set(group.map((g) => g.host))).sort();
      if (distinctHosts.length < 2) continue;

      const distinctHashes = new Set(
        group.map((g) => g.yamlHash).filter(Boolean)
      );
      const hasYamlDrift = distinctHashes.size > 1;

      const sortedItems = [...group].sort((a, b) =>
        a.host.localeCompare(b.host, undefined, { sensitivity: "base" })
      );

      duplicateGroups.push({
        stackName: sortedItems[0].stackName,
        hosts: distinctHosts,
        hasYamlDrift,
        items: sortedItems,
      });

      for (const item of sortedItems) {
        duplicateHostsByKey.set(`${item.host}::${item.stackName}`, {
          hosts: distinctHosts,
          drifted: hasYamlDrift,
        });
      }
    }

    duplicateGroups.sort((a, b) => {
      // Surface drifted duplicates first, then alphabetical
      if (a.hasYamlDrift !== b.hasYamlDrift) {
        return a.hasYamlDrift ? -1 : 1;
      }
      return a.stackName.localeCompare(b.stackName, undefined, {
        sensitivity: "base",
      });
    });

    // 2. Multi-manager conflicts & orphan containers
    const managerConflicts = stacks.filter((s) => s.managerConflict);
    const orphanStacks = stacks.filter((s) => s.isOrphan);

    // 3. Enrich stack frontmatter with hygiene flags so Bases views can query them
    for (const s of stacks) {
      const dupInfo = duplicateHostsByKey.get(`${s.host}::${s.stackName}`);
      await this.app.fileManager.processFrontMatter(
        s.file,
        (fm: Record<string, unknown>) => {
          fm.is_duplicate = Boolean(dupInfo);
          fm.duplicate_hosts = dupInfo ? dupInfo.hosts : [];
          fm.yaml_drifted = dupInfo ? dupInfo.drifted : false;
          fm.is_orphan = s.isOrphan;
        }
      );
    }

    const reportPath = normalizePath(`${dashboardsRoot}/Fleet-Hygiene-Audit.md`);
    const basePath = normalizePath(`${dashboardsRoot}/Fleet-Hygiene.base`);

    await this.upsertFile(
      reportPath,
      this.renderAuditMarkdown(
        stacks.length,
        duplicateGroups,
        managerConflicts,
        orphanStacks
      )
    );
    await this.upsertFile(basePath, this.renderHygieneBase(serversRoot));

    return {
      totalStacksScanned: stacks.length,
      duplicateGroups,
      driftedGroupsCount: duplicateGroups.filter((d) => d.hasYamlDrift).length,
      managerConflicts,
      orphanStacks,
      reportPath,
      basePath,
    };
  }

  private collectSyncedStacks(serversRoot: string): AuditedStackItem[] {
    const prefix = `${serversRoot}/`;
    const items: AuditedStackItem[] = [];

    for (const file of this.app.vault.getMarkdownFiles()) {
      if (!file.path.startsWith(prefix)) continue;

      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (fm?.type !== "docker-stack") continue;

      const host = String(fm.host || file.parent?.name || "Unknown").trim();
      const stackName = String(fm.stack_name || file.basename).trim();
      const manager = String(fm.manager || "standalone").trim().toLowerCase();
      const managedBy = String(fm.managed_by || "").trim();
      const allManagedBy = Array.isArray(fm.all_managers)
        ? fm.all_managers.map((m) => String(m).trim())
        : [];
      const ports = Array.isArray(fm.ports)
        ? fm.ports.map((p) => String(p).trim()).filter(Boolean)
        : [];
      const bindMounts = Array.isArray(fm.bind_mounts)
        ? fm.bind_mounts.map((m) => String(m).trim()).filter(Boolean)
        : [];

      // Standalone engine containers without a Compose project group are flagged as orphans
      const isOrphan =
        manager === "standalone" &&
        (managedBy.toLowerCase().includes("orphan") ||
          managedBy.toLowerCase().includes("standalone"));

      items.push({
        file,
        host,
        stackName,
        normalizedName: this.normalizeStackName(stackName),
        status: String(fm.status || "running").trim().toLowerCase(),
        ragStatus: String(fm.rag_status || "green").trim().toLowerCase(),
        manager,
        managedBy,
        managerConflict: Boolean(fm.manager_conflict),
        allManagedBy,
        yamlHash: String(fm.yaml_hash || "").trim(),
        ports,
        bindMounts,
        isOrphan,
      });
    }

    return items.sort((a, b) => {
      const hostCmp = a.host.localeCompare(b.host, undefined, {
        sensitivity: "base",
      });
      if (hostCmp !== 0) return hostCmp;
      return a.stackName.localeCompare(b.stackName, undefined, {
        sensitivity: "base",
      });
    });
  }

  private normalizeStackName(raw: string): string {
    return raw
      .toLowerCase()
      .replace(/[-_]+/g, "-")
      .replace(/-(prod|staging|dev|backup|replica|primary|secondary|\d+)$/, "")
      .trim();
  }

  private renderAuditMarkdown(
    totalStacks: number,
    duplicateGroups: DuplicateGroupSummary[],
    managerConflicts: AuditedStackItem[],
    orphanStacks: AuditedStackItem[]
  ): string {
    const driftedCount = duplicateGroups.filter((d) => d.hasYamlDrift).length;

    const lines: string[] = [
      "---",
      "type: docker-hygiene-audit",
      `last_audited: "${new Date().toISOString()}"`,
      `total_stacks: ${totalStacks}`,
      `duplicate_services: ${duplicateGroups.length}`,
      `drifted_services: ${driftedCount}`,
      `manager_conflicts: ${managerConflicts.length}`,
      `orphan_containers: ${orphanStacks.length}`,
      "---",
      "",
      "# Docker Fleet Hygiene, Duplicate & Drift Audit",
      "",
      "> Interactive Bases table: [[Fleet-Hygiene.base]]",
      "",
      `- **Total Stacks Audited:** ${totalStacks}`,
      `- **Multi-Host Duplicate Services:** ${duplicateGroups.length} (${driftedCount} with YAML config drift)`,
      `- **Multi-Manager Control-Plane Overlaps:** ${managerConflicts.length}`,
      `- **Orphan / Non-Compose Containers:** ${orphanStacks.length}`,
      "",
      "## 1. Cross-Host Duplicate Stacks & Config Drift",
      "",
    ];

    if (duplicateGroups.length === 0) {
      lines.push("*No duplicate stack names detected across hosts.*");
    } else {
      lines.push(
        "| Service | Hosts | Config Sync | Host Instances & YAML Hash | Exposed Ports |"
      );
      lines.push("| :--- | :--- | :--- | :--- | :--- |");

      for (const grp of duplicateGroups) {
        const driftBadge = grp.hasYamlDrift
          ? "🟠 **YAML Drift**"
          : "🟢 Identical";
        const hostInstances = grp.items
          .map(
            (i) =>
              `[[Servers/${i.host}/${i.file.basename}\\|${i.host}]] (\`${i.yamlHash.slice(0, 8) || "n/a"}\`, ${i.status})`
          )
          .join("<br>");
        const allPorts = Array.from(
          new Set(grp.items.flatMap((i) => i.ports))
        );
        const portsCell =
          allPorts.length > 0
            ? allPorts.map((p) => `\`${p}\``).join(", ")
            : "—";

        lines.push(
          `| **${grp.stackName}** | ${grp.hosts.join(", ")} | ${driftBadge} | ${hostInstances} | ${portsCell} |`
        );
      }
    }

    lines.push("", "## 2. Multi-Manager Overlap (Control-Plane Conflicts)", "");

    if (managerConflicts.length === 0) {
      lines.push(
        "*No stacks are simultaneously claimed by conflicting orchestrators (e.g., Dockhand + Portainer).*"
      );
    } else {
      lines.push("| Host | Stack | Reported Managers | Active Primary |");
      lines.push("| :--- | :--- | :--- | :--- |");
      for (const mc of managerConflicts) {
        lines.push(
          `| **${mc.host}** | [[Servers/${mc.host}/${mc.file.basename}\\|${mc.stackName}]] | ${mc.allManagedBy.join(" + ")} | ${mc.managedBy} |`
        );
      }
    }

    lines.push("", "## 3. Orphan & Non-Compose Containers", "");

    if (orphanStacks.length === 0) {
      lines.push(
        "*All detected workloads are managed under a Compose stack or orchestrator project.*"
      );
    } else {
      lines.push("| Host | Container / Stack | Status | Ports | Bind Mounts |");
      lines.push("| :--- | :--- | :--- | :--- | :--- |");
      for (const orph of orphanStacks) {
        const portsStr =
          orph.ports.length > 0
            ? orph.ports.map((p) => `\`${p}\``).join(", ")
            : "—";
        const mountsStr =
          orph.bindMounts.length > 0
            ? orph.bindMounts.map((m) => `\`${m}\``).join(", ")
            : "—";
        lines.push(
          `| **${orph.host}** | [[Servers/${orph.host}/${orph.file.basename}\\|${orph.stackName}]] | ${orph.status} | ${portsStr} | ${mountsStr} |`
        );
      }
    }

    lines.push("");
    return lines.join("\n");
  }

  private renderHygieneBase(serversFolder: string): string {
    return [
      "filters:",
      "  and:",
      `    - file.inFolder("${serversFolder}")`,
      '    - type == "docker-stack"',
      "views:",
      "  - type: table",
      "    name: Multi-Host Duplicates & Drift",
      "    filters:",
      "      and:",
      "        - is_duplicate == true",
      "    order:",
      "      - file.name",
      "      - host",
      "      - yaml_drifted",
      "      - duplicate_hosts",
      "      - status",
      "      - ports",
      "      - last_changed",
      "    sort:",
      "      - property: file.name",
      "        direction: ASC",
      "      - property: host",
      "        direction: ASC",
      "  - type: table",
      "    name: Orphan & Multi-Manager Flags",
      "    filters:",
      "      or:",
      "        - is_orphan == true",
      "        - manager_conflict == true",
      "    order:",
      "      - host",
      "      - file.name",
      "      - is_orphan",
      "      - manager_conflict",
      "      - managed_by",
      "      - status",
      "      - ports",
      "",
    ].join("\n");
  }

  private async upsertFile(filePath: string, content: string): Promise<void> {
    const existing = this.app.vault.getAbstractFileByPath(filePath);
    if (existing instanceof TFile) {
      await this.app.vault.modify(existing, content);
    } else {
      await this.app.vault.create(filePath, content);
    }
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