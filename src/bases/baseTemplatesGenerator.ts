import { App, TFile, TFolder, normalizePath } from "obsidian";

export class BaseTemplatesGenerator {
  constructor(private app: App) {}

  /**
   * Ensures `Docker/Dashboards/` and `Docker/Servers/` exist, migrates any legacy
   * `Docker/<Host>/<stack>.md` notes into `Docker/Servers/<Host>/<stack>.md`,
   * and generates the 4 pre-built `.base` dashboard files inside `Docker/Dashboards/`.
   */
  public async generateAllDashboards(
    targetFolder: string,
    overwriteExisting = false
  ): Promise<{
    dashboardsFolder: string;
    serversFolder: string;
    createdFiles: string[];
    migratedNotes: number;
  }> {
    const cleanRoot = normalizePath(targetFolder || "Docker");
    const dashboardsFolder = normalizePath(`${cleanRoot}/Dashboards`);
    const serversFolder = normalizePath(`${cleanRoot}/Servers`);

    await this.ensureFolderExists(cleanRoot);
    await this.ensureFolderExists(dashboardsFolder);
    await this.ensureFolderExists(serversFolder);

    const migratedNotes = await this.migrateLegacyHostFolders(
      cleanRoot,
      serversFolder
    );

    const templates: Array<{ filename: string; content: string }> = [
      {
        filename: "Host-Cards.base",
        content: this.buildHostCardsBase(serversFolder),
      },
      {
        filename: "Port-and-Mount-Matrix.base",
        content: this.buildPortAndMountMatrixBase(serversFolder),
      },
      {
        filename: "RAG-Triage-Board.base",
        content: this.buildRagTriageBase(serversFolder),
      },
      {
        filename: "Fleet-Capacity.base",
        content: this.buildFleetCapacityBase(serversFolder),
      },
    ];

    const createdFiles: string[] = [];

    for (const tpl of templates) {
      const fullPath = normalizePath(`${dashboardsFolder}/${tpl.filename}`);
      const existing = this.app.vault.getAbstractFileByPath(fullPath);

      if (!existing) {
        await this.app.vault.create(fullPath, tpl.content);
        createdFiles.push(fullPath);
      } else if (overwriteExisting && existing instanceof TFile) {
        await this.app.vault.modify(existing, tpl.content);
        createdFiles.push(fullPath);
      }
    }

    return {
      dashboardsFolder,
      serversFolder,
      createdFiles,
      migratedNotes,
    };
  }

  /**
   * Moves legacy `Docker/<Host>/<stack>.md` files into `Docker/Servers/<Host>/<stack>.md`
   * while ignoring `Dashboards`, `Servers`, and `_docker-history`.
   */
  private async migrateLegacyHostFolders(
    cleanRoot: string,
    serversFolder: string
  ): Promise<number> {
    const rootAbstract = this.app.vault.getAbstractFileByPath(cleanRoot);
    if (!(rootAbstract instanceof TFolder)) return 0;

    const reservedNames = new Set([
      "dashboards",
      "servers",
      "_docker-history",
      ".docker-history",
    ]);

    let movedCount = 0;

    for (const child of [...rootAbstract.children]) {
      if (!(child instanceof TFolder)) continue;
      if (reservedNames.has(child.name.toLowerCase())) continue;

      // Verify this subfolder contains docker-stack notes before moving it
      const stackFiles = child.children.filter(
        (f): f is TFile =>
          f instanceof TFile &&
          f.extension === "md" &&
          this.app.metadataCache.getFileCache(f)?.frontmatter?.type ===
            "docker-stack"
      );

      if (stackFiles.length === 0) continue;

      const destHostFolder = normalizePath(`${serversFolder}/${child.name}`);
      await this.ensureFolderExists(destHostFolder);

      for (const stackFile of stackFiles) {
        const destFilePath = normalizePath(
          `${destHostFolder}/${stackFile.name}`
        );
        const alreadyThere = this.app.vault.getAbstractFileByPath(destFilePath);
        if (!alreadyThere) {
          await this.app.fileManager.renameFile(stackFile, destFilePath);
          movedCount++;
        }
      }

      // Trash empty legacy host folder respecting user's deletion preference
      if (child.children.length === 0) {
        await this.app.fileManager.trashFile(child);
      }
    }

    return movedCount;
  }

  private buildHostCardsBase(serversFolder: string): string {
    return [
      "filters:",
      "  and:",
      `    - file.inFolder("${serversFolder}")`,
      '    - type == "docker-stack"',
      "views:",
      "  - type: cards",
      "    name: Stack Cards",
      "    order:",
      "      - file.name",
      "      - host",
      "      - rag_status",
      "      - description",
      "      - status",
      "      - ports",
      "    sort:",
      "      - property: file.name",
      "        direction: ASC",
      "",
    ].join("\n");
  }

  private buildPortAndMountMatrixBase(serversFolder: string): string {
    return [
      "filters:",
      "  and:",
      `    - file.inFolder("${serversFolder}")`,
      '    - type == "docker-stack"',
      "views:",
      "  - type: table",
      "    name: Cross-Host Port & Bind-Mount Matrix",
      "    order:",
      "      - host",
      "      - file.name",
      "      - status",
      "      - ports",
      "      - bind_mounts",
      "      - networks",
      "      - hardware_devices",
      "    sort:",
      "      - property: host",
      "        direction: ASC",
      "      - property: file.name",
      "        direction: ASC",
      "  - type: table",
      "    name: Hardware Passthrough & Node-Pinned Stacks",
      "    filters:",
      "      and:",
      "        - '!hardware_devices.isEmpty()'",
      "    order:",
      "      - host",
      "      - file.name",
      "      - hardware_devices",
      "      - bind_mounts",
      "      - status",
      "",
    ].join("\n");
  }

  private buildRagTriageBase(serversFolder: string): string {
    return [
      "filters:",
      "  and:",
      `    - file.inFolder("${serversFolder}")`,
      '    - type == "docker-stack"',
      "views:",
      "  - type: table",
      "    name: Action Required (Red & Amber)",
      "    filters:",
      "      or:",
      '        - rag_status == "red"',
      '        - rag_status == "amber"',
      "    order:",
      "      - rag_status",
      "      - host",
      "      - file.name",
      "      - status",
      "      - pending_updates",
      "      - update_details",
      "      - cve_critical",
      "      - cve_high",
      "      - restart_count_24h",
      "    sort:",
      "      - property: rag_status",
      "        direction: DESC",
      "      - property: host",
      "        direction: ASC",
      "  - type: cards",
      "    name: All Stacks by Health",
      "    groupBy:",
      "      property: rag_status",
      "      direction: DESC",
      "    order:",
      "      - file.name",
      "      - host",
      "      - status",
      "      - pending_updates",
      "      - update_details",
      "",
    ].join("\n");
  }

  private buildFleetCapacityBase(serversFolder: string): string {
    return [
      "filters:",
      "  and:",
      `    - file.inFolder("${serversFolder}")`,
      '    - type == "docker-stack"',
      "views:",
      "  - type: table",
      "    name: Fleet Capacity & Orchestrator Summary",
      "    groupBy:",
      "      property: host",
      "      direction: ASC",
      "    order:",
      "      - file.name",
      "      - status",
      "      - containers_running",
      "      - containers_total",
      "      - disk_mb",
      "      - managed_by",
      "      - last_changed",
      "    sort:",
      "      - property: disk_mb",
      "        direction: DESC",
      "",
    ].join("\n");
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