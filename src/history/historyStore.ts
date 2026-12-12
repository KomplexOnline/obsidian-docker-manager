import { App, TFile, TFolder, normalizePath } from "obsidian";

export interface YamlSnapshotEntry {
  id: string;
  timestampLabel: string;
  shortHash: string;
  filePath: string;
}

export class YamlHistoryStore {
  constructor(private app: App) {}

  /**
   * Saves a timestamped YAML snapshot under `<targetFolder>/_docker-history/<host>/<stack>/`
   * if no snapshot with the exact same `yamlHash` already exists as the latest entry.
   */
  public async saveSnapshotIfNew(
    targetFolder: string,
    host: string,
    stackName: string,
    yamlHash: string,
    sanitizedYaml: string
  ): Promise<string | null> {
    const folderPath = this.getStackHistoryFolder(
      targetFolder,
      host,
      stackName
    );
    await this.ensureFolderExists(folderPath);

    const existing = await this.listSnapshots(targetFolder, host, stackName);
    const shortHash = yamlHash.slice(0, 8);

    // Avoid duplicate consecutive snapshots with identical hash
    if (existing.length > 0 && existing[0].shortHash === shortHash) {
      return null;
    }

    const safeTimestamp = new Date()
      .toISOString()
      .replace(/[:.]/g, "-")
      .replace("T", "_")
      .replace("Z", "Z");

    const fileName = `${safeTimestamp}_${shortHash}.yml`;
    const filePath = normalizePath(`${folderPath}/${fileName}`);

    const existingFile = this.app.vault.getAbstractFileByPath(filePath);
    if (!(existingFile instanceof TFile)) {
      await this.app.vault.create(filePath, sanitizedYaml);
    }

    return filePath;
  }

  /**
   * Lists all saved snapshots for a given (host, stackName), sorted newest first.
   */
  public async listSnapshots(
    targetFolder: string,
    host: string,
    stackName: string
  ): Promise<YamlSnapshotEntry[]> {
    const folderPath = this.getStackHistoryFolder(
      targetFolder,
      host,
      stackName
    );
    const folder = this.app.vault.getAbstractFileByPath(folderPath);
    if (!(folder instanceof TFolder)) {
      return [];
    }

    const entries: YamlSnapshotEntry[] = [];
    for (const child of folder.children) {
      if (child instanceof TFile && child.extension === "yml") {
        const parsed = this.parseSnapshotFilename(child.basename, child.path);
        if (parsed) {
          entries.push(parsed);
        }
      }
    }

    // Sort newest first by filename timestamp
    return entries.sort((a, b) => b.id.localeCompare(a.id));
  }

  public async readSnapshotContent(filePath: string): Promise<string> {
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (file instanceof TFile) {
      return this.app.vault.read(file);
    }
    return "";
  }

  public getStackHistoryFolder(
    targetFolder: string,
    host: string,
    stackName: string
  ): string {
    const safeHost = this.sanitizePathSegment(host);
    const safeStack = this.sanitizePathSegment(stackName);
    return normalizePath(
      `${targetFolder}/_docker-history/${safeHost}/${safeStack}`
    );
  }

  private parseSnapshotFilename(
    basename: string,
    filePath: string
  ): YamlSnapshotEntry | null {
    const lastUnderscore = basename.lastIndexOf("_");
    if (lastUnderscore === -1) {
      return {
        id: basename,
        timestampLabel: basename,
        shortHash: "unknown",
        filePath,
      };
    }

    const rawTs = basename.slice(0, lastUnderscore);
    const shortHash = basename.slice(lastUnderscore + 1);
    const prettyTs = rawTs
      .replace("_", " ")
      .replace(/-(\d{2})-(\d{2})-\d{3}Z$/, ":$1:$2 UTC");

    return {
      id: basename,
      timestampLabel: prettyTs,
      shortHash,
      filePath,
    };
  }

  private async ensureFolderExists(folderPath: string): Promise<void> {
    const parts = folderPath.split("/").filter(Boolean);
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const existing = this.app.vault.getAbstractFileByPath(current);
      if (!existing) {
        try {
          await this.app.vault.createFolder(current);
        } catch {
          // Ignore if folder was created concurrently
        }
      } else if (!(existing instanceof TFolder)) {
        throw new Error(`Path conflict: ${current} exists and is not a folder.`);
      }
    }
  }

  private sanitizePathSegment(segment: string): string {
    return segment.replace(/[\\/:*?"<>|]/g, "-").trim() || "unnamed";
  }
}