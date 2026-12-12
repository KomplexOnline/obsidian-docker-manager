import { App, Modal, Notice } from "obsidian";
import { YamlHistoryStore, YamlSnapshotEntry } from "../history/historyStore";

interface DiffRow {
  type: "equal" | "removed" | "added";
  leftLineNum: number | null;
  rightLineNum: number | null;
  leftText: string;
  rightText: string;
}

export class YamlDiffModal extends Modal {
  private snapshots: YamlSnapshotEntry[] = [];
  private leftIndex = 1; // Older revision
  private rightIndex = 0; // Newer revision (-1 = Current Live YAML)
  private leftYaml = "";
  private rightYaml = "";

  constructor(
    app: App,
    private historyStore: YamlHistoryStore,
    private targetFolder: string,
    private host: string,
    private stackName: string,
    private currentLiveYaml: string
  ) {
    super(app);
  }

  async onOpen(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("docker-yaml-diff-modal");
    this.modalEl.addClass("docker-yaml-diff-modal-shell");

    this.snapshots = await this.historyStore.listSnapshots(
      this.targetFolder,
      this.host,
      this.stackName
    );

    if (this.snapshots.length === 0) {
      contentEl.createEl("h3", {
        text: `YAML History: ${this.stackName} (${this.host})`,
      });
      contentEl.createEl("p", {
        text: "No historical snapshots recorded yet. Run a sync after changing this stack's Compose configuration to capture version history.",
      });
      return;
    }

    // Default: compare previous snapshot (index 1 if available, else 0) against Current Live YAML
    this.leftIndex = this.snapshots.length > 1 ? 1 : 0;
    this.rightIndex = -1; // -1 represents Current Live YAML

    await this.loadSelectedContents();
    this.render();
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private async loadSelectedContents(): Promise<void> {
    if (this.leftIndex === -1) {
      this.leftYaml = this.currentLiveYaml;
    } else if (this.snapshots[this.leftIndex]) {
      this.leftYaml = await this.historyStore.readSnapshotContent(
        this.snapshots[this.leftIndex].filePath
      );
    }

    if (this.rightIndex === -1) {
      this.rightYaml = this.currentLiveYaml;
    } else if (this.snapshots[this.rightIndex]) {
      this.rightYaml = await this.historyStore.readSnapshotContent(
        this.snapshots[this.rightIndex].filePath
      );
    }
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();

    const header = contentEl.createDiv({ cls: "docker-yaml-diff-header" });

    header.createEl("h3", {
      text: `YAML Version History & Diff — ${this.stackName} (${this.host})`,
      cls: "docker-yaml-diff-title",
    });

    header.createSpan({
      text: `${this.snapshots.length} snapshot(s) saved`,
      cls: "docker-yaml-diff-badge",
    });

    // Controls bar: Left selector, Right selector, and Rollback Copy button
    const controls = contentEl.createDiv({ cls: "docker-yaml-diff-controls" });

    // Left (Older) revision selector
    const leftGroup = controls.createDiv({ cls: "docker-yaml-diff-group" });
    leftGroup.createEl("strong", { text: "Base (Older):" });

    const leftSelect = leftGroup.createEl("select", {
      cls: "docker-yaml-diff-select",
    });
    this.buildRevisionOptions(leftSelect, this.leftIndex);
    leftSelect.addEventListener("change", () => {
      void (async () => {
        this.leftIndex = Number.parseInt(leftSelect.value, 10);
        await this.loadSelectedContents();
        this.render();
      })();
    });

    // Right (Newer) revision selector
    const rightGroup = controls.createDiv({ cls: "docker-yaml-diff-group" });
    rightGroup.createEl("strong", { text: "Compare (Newer):" });

    const rightSelect = rightGroup.createEl("select", {
      cls: "docker-yaml-diff-select",
    });
    this.buildRevisionOptions(rightSelect, this.rightIndex);
    rightSelect.addEventListener("change", () => {
      void (async () => {
        this.rightIndex = Number.parseInt(rightSelect.value, 10);
        await this.loadSelectedContents();
        this.render();
      })();
    });

    // One-click Rollback Copy button
    const copyBtn = controls.createEl("button", {
      text: "Copy Base YAML (Rollback)",
      cls: "mod-cta docker-yaml-diff-copy-btn",
    });
    copyBtn.addEventListener("click", () => {
      void (async () => {
        await navigator.clipboard.writeText(this.leftYaml);
        new Notice(
          "Copied Base YAML to clipboard — paste into Dockhand or Portainer to roll back."
        );
      })();
    });

    // Compute diff rows
    const diffRows = this.computeLineDiff(this.leftYaml, this.rightYaml);
    const hasChanges = diffRows.some((r) => r.type !== "equal");

    if (!hasChanges) {
      const noDiffNotice = contentEl.createDiv({
        cls: "docker-yaml-diff-empty",
      });
      noDiffNotice.setText(
        "No line differences between the two selected revisions."
      );
    }

    // Side-by-side table container
    const tableWrap = contentEl.createDiv({
      cls: "docker-yaml-diff-table-wrap",
    });

    const table = tableWrap.createEl("table", {
      cls: "docker-yaml-diff-table",
    });

    const tbody = table.createEl("tbody");

    for (const row of diffRows) {
      const tr = tbody.createEl("tr");

      // Left cell
      const tdLeftNum = tr.createEl("td", {
        cls:
          row.type === "removed"
            ? "docker-yaml-diff-line-num docker-yaml-diff-removed"
            : "docker-yaml-diff-line-num",
      });
      tdLeftNum.setText(row.leftLineNum !== null ? String(row.leftLineNum) : "");

      const tdLeft = tr.createEl("td", {
        cls:
          row.type === "removed"
            ? "docker-yaml-diff-cell docker-yaml-diff-cell-left docker-yaml-diff-removed"
            : "docker-yaml-diff-cell docker-yaml-diff-cell-left",
      });

      if (row.type === "removed") {
        tdLeft.setText(`- ${row.leftText}`);
      } else {
        tdLeft.setText(row.leftText ? `  ${row.leftText}` : "");
      }

      // Right cell
      const tdRightNum = tr.createEl("td", {
        cls:
          row.type === "added"
            ? "docker-yaml-diff-line-num docker-yaml-diff-added"
            : "docker-yaml-diff-line-num",
      });
      tdRightNum.setText(
        row.rightLineNum !== null ? String(row.rightLineNum) : ""
      );

      const tdRight = tr.createEl("td", {
        cls:
          row.type === "added"
            ? "docker-yaml-diff-cell docker-yaml-diff-added"
            : "docker-yaml-diff-cell",
      });

      if (row.type === "added") {
        tdRight.setText(`+ ${row.rightText}`);
      } else {
        tdRight.setText(row.rightText ? `  ${row.rightText}` : "");
      }
    }
  }

  private buildRevisionOptions(
    selectEl: HTMLSelectElement,
    selectedValue: number
  ): void {
    const liveOpt = selectEl.createEl("option", {
      value: "-1",
      text: "Current Live YAML",
    });
    if (selectedValue === -1) liveOpt.selected = true;

    this.snapshots.forEach((snap, idx) => {
      const opt = selectEl.createEl("option", {
        value: String(idx),
        text: `${snap.timestampLabel} (${snap.shortHash})`,
      });
      if (selectedValue === idx) opt.selected = true;
    });
  }

  /**
   * LCS-based line diff producing side-by-side aligned rows.
   */
  private computeLineDiff(oldText: string, newText: string): DiffRow[] {
    const a = oldText.replace(/\r\n/g, "\n").split("\n");
    const b = newText.replace(/\r\n/g, "\n").split("\n");
    const m = a.length;
    const n = b.length;

    // DP table for Longest Common Subsequence
    const dp: number[][] = Array.from({ length: m + 1 }, () =>
      new Array<number>(n + 1).fill(0)
    );

    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          dp[i][j] = 1 + dp[i + 1][j + 1];
        } else {
          dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
    }

    const rows: DiffRow[] = [];
    let i = 0;
    let j = 0;
    let leftLine = 1;
    let rightLine = 1;

    while (i < m && j < n) {
      if (a[i] === b[j]) {
        rows.push({
          type: "equal",
          leftLineNum: leftLine++,
          rightLineNum: rightLine++,
          leftText: a[i],
          rightText: b[j],
        });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        rows.push({
          type: "removed",
          leftLineNum: leftLine++,
          rightLineNum: null,
          leftText: a[i],
          rightText: "",
        });
        i++;
      } else {
        rows.push({
          type: "added",
          leftLineNum: null,
          rightLineNum: rightLine++,
          leftText: "",
          rightText: b[j],
        });
        j++;
      }
    }

    while (i < m) {
      rows.push({
        type: "removed",
        leftLineNum: leftLine++,
        rightLineNum: null,
        leftText: a[i],
        rightText: "",
      });
      i++;
    }

    while (j < n) {
      rows.push({
        type: "added",
        leftLineNum: null,
        rightLineNum: rightLine++,
        leftText: "",
        rightText: b[j],
      });
      j++;
    }

    return rows;
  }
}