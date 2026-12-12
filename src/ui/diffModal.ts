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
  private rightIndex = 0; // Newer revision (0 = Current Live YAML)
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

    // Widen modal for side-by-side YAML comparison
    this.modalEl.style.width = "90vw";
    this.modalEl.style.maxWidth = "1200px";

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

    const header = contentEl.createDiv();
    header.style.display = "flex";
    header.style.justifyContent = "space-between";
    header.style.alignItems = "center";
    header.style.marginBottom = "12px";

    header.createEl("h3", {
      text: `YAML Version History & Diff — ${this.stackName} (${this.host})`,
    }).style.margin = "0";

    const badge = header.createSpan({
      text: `${this.snapshots.length} snapshot(s) saved`,
    });
    badge.style.fontSize = "0.85em";
    badge.style.color = "var(--text-muted)";

    // Controls bar: Left selector, Right selector, and Rollback Copy button
    const controls = contentEl.createDiv();
    controls.style.display = "flex";
    controls.style.flexWrap = "wrap";
    controls.style.gap = "12px";
    controls.style.alignItems = "center";
    controls.style.marginBottom = "12px";
    controls.style.padding = "10px";
    controls.style.borderRadius = "6px";
    controls.style.backgroundColor = "var(--background-secondary)";

    // Left (Older) revision selector
    const leftGroup = controls.createDiv();
    leftGroup.style.display = "flex";
    leftGroup.style.alignItems = "center";
    leftGroup.style.gap = "6px";
    leftGroup.createEl("strong", { text: "Base (Older):" });

    const leftSelect = leftGroup.createEl("select");
    leftSelect.style.padding = "4px 8px";
    this.buildRevisionOptions(leftSelect, this.leftIndex);
    leftSelect.addEventListener("change", async () => {
      this.leftIndex = Number.parseInt(leftSelect.value, 10);
      await this.loadSelectedContents();
      this.render();
    });

    // Right (Newer) revision selector
    const rightGroup = controls.createDiv();
    rightGroup.style.display = "flex";
    rightGroup.style.alignItems = "center";
    rightGroup.style.gap = "6px";
    rightGroup.createEl("strong", { text: "Compare (Newer):" });

    const rightSelect = rightGroup.createEl("select");
    rightSelect.style.padding = "4px 8px";
    this.buildRevisionOptions(rightSelect, this.rightIndex);
    rightSelect.addEventListener("change", async () => {
      this.rightIndex = Number.parseInt(rightSelect.value, 10);
      await this.loadSelectedContents();
      this.render();
    });

    // One-click Rollback Copy button
    const copyBtn = controls.createEl("button", {
      text: "Copy Base YAML (Rollback)",
      cls: "mod-cta",
    });
    copyBtn.style.marginLeft = "auto";
    copyBtn.style.cursor = "pointer";
    copyBtn.addEventListener("click", async () => {
      await navigator.clipboard.writeText(this.leftYaml);
      new Notice(
        "Copied Base YAML to clipboard — paste into Dockhand or Portainer to roll back."
      );
    });

    // Compute diff rows
    const diffRows = this.computeLineDiff(this.leftYaml, this.rightYaml);
    const hasChanges = diffRows.some((r) => r.type !== "equal");

    if (!hasChanges) {
      const noDiffNotice = contentEl.createDiv();
      noDiffNotice.style.padding = "8px 12px";
      noDiffNotice.style.marginBottom = "10px";
      noDiffNotice.style.borderRadius = "6px";
      noDiffNotice.style.backgroundColor = "var(--background-secondary-alt)";
      noDiffNotice.style.color = "var(--text-muted)";
      noDiffNotice.setText(
        "No line differences between the two selected revisions."
      );
    }

    // Side-by-side table container
    const tableWrap = contentEl.createDiv();
    tableWrap.style.maxHeight = "65vh";
    tableWrap.style.overflowY = "auto";
    tableWrap.style.border = "1px solid var(--background-modifier-border)";
    tableWrap.style.borderRadius = "6px";
    tableWrap.style.fontFamily = "var(--font-monospace)";
    tableWrap.style.fontSize = "12px";

    const table = tableWrap.createEl("table");
    table.style.width = "100%";
    table.style.borderCollapse = "collapse";
    table.style.tableLayout = "fixed";

    const tbody = table.createEl("tbody");

    for (const row of diffRows) {
      const tr = tbody.createEl("tr");

      // Left cell
      const tdLeftNum = tr.createEl("td");
      tdLeftNum.style.width = "36px";
      tdLeftNum.style.textAlign = "right";
      tdLeftNum.style.padding = "2px 6px";
      tdLeftNum.style.userSelect = "none";
      tdLeftNum.style.color = "var(--text-faint)";
      tdLeftNum.style.borderRight = "1px solid var(--background-modifier-border)";
      tdLeftNum.setText(row.leftLineNum !== null ? String(row.leftLineNum) : "");

      const tdLeft = tr.createEl("td");
      tdLeft.style.padding = "2px 8px";
      tdLeft.style.whiteSpace = "pre-wrap";
      tdLeft.style.wordBreak = "break-word";
      tdLeft.style.borderRight = "1px solid var(--background-modifier-border)";

      if (row.type === "removed") {
        tdLeft.style.backgroundColor = "rgba(239, 68, 68, 0.18)";
        tdLeftNum.style.backgroundColor = "rgba(239, 68, 68, 0.18)";
        tdLeft.setText(`- ${row.leftText}`);
      } else {
        tdLeft.setText(row.leftText ? `  ${row.leftText}` : "");
      }

      // Right cell
      const tdRightNum = tr.createEl("td");
      tdRightNum.style.width = "36px";
      tdRightNum.style.textAlign = "right";
      tdRightNum.style.padding = "2px 6px";
      tdRightNum.style.userSelect = "none";
      tdRightNum.style.color = "var(--text-faint)";
      tdRightNum.style.borderRight = "1px solid var(--background-modifier-border)";
      tdRightNum.setText(
        row.rightLineNum !== null ? String(row.rightLineNum) : ""
      );

      const tdRight = tr.createEl("td");
      tdRight.style.padding = "2px 8px";
      tdRight.style.whiteSpace = "pre-wrap";
      tdRight.style.wordBreak = "break-word";

      if (row.type === "added") {
        tdRight.style.backgroundColor = "rgba(34, 197, 94, 0.18)";
        tdRightNum.style.backgroundColor = "rgba(34, 197, 94, 0.18)";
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