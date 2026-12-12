import { MarkdownPostProcessorContext, Notice } from "obsidian";

export type OpenHistoryCallback = (
  sourcePath: string,
  currentYamlBody: string
) => void;

/**
 * Renders `docker-yaml-readonly` fenced blocks as locked read-only widgets
 * with a lock badge, one-click Copy YAML button, and History / Diff button.
 */
export function renderReadonlyDockerYaml(
  source: string,
  el: HTMLElement,
  ctx: MarkdownPostProcessorContext,
  onOpenHistory?: OpenHistoryCallback
): void {
  const lines = source.split(/\r?\n/);
  let lockLabel = "Managed by Docker Fleet Manager — Read-Only";
  let yamlBody = source;

  if (lines.length > 0 && lines[0].startsWith("# Managed by ")) {
    lockLabel = lines[0].replace(/^#\s*/, "").trim();
    yamlBody = lines.slice(1).join("\n");
  }

  const wrapper = el.createDiv({ cls: "docker-readonly-wrapper" });
  wrapper.style.border = "1px solid var(--background-modifier-border)";
  wrapper.style.borderRadius = "8px";
  wrapper.style.overflow = "hidden";
  wrapper.style.margin = "12px 0";
  wrapper.style.backgroundColor = "var(--background-secondary)";

  // Header bar with lock badge + action buttons
  const header = wrapper.createDiv({ cls: "docker-readonly-header" });
  header.style.display = "flex";
  header.style.justifyContent = "space-between";
  header.style.alignItems = "center";
  header.style.padding = "8px 12px";
  header.style.borderBottom = "1px solid var(--background-modifier-border)";
  header.style.backgroundColor = "var(--background-secondary-alt)";
  header.style.fontSize = "0.85em";

  const badge = header.createSpan({ cls: "docker-readonly-badge" });
  badge.style.display = "inline-flex";
  badge.style.alignItems = "center";
  badge.style.gap = "6px";
  badge.style.fontWeight = "600";
  badge.style.color = "var(--text-muted)";
  badge.setText(`🔒 ${lockLabel}`);

  const buttonGroup = header.createDiv();
  buttonGroup.style.display = "flex";
  buttonGroup.style.gap = "6px";

  if (onOpenHistory) {
    const historyBtn = buttonGroup.createEl("button", {
      text: "History / Diff",
      cls: "docker-readonly-history-btn",
    });
    historyBtn.style.cursor = "pointer";
    historyBtn.style.fontSize = "0.85em";
    historyBtn.style.padding = "3px 10px";
    historyBtn.addEventListener("click", (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      onOpenHistory(ctx.sourcePath, yamlBody);
    });
  }

  const copyBtn = buttonGroup.createEl("button", {
    text: "Copy YAML",
    cls: "docker-readonly-copy-btn",
  });
  copyBtn.style.cursor = "pointer";
  copyBtn.style.fontSize = "0.85em";
  copyBtn.style.padding = "3px 10px";

  copyBtn.addEventListener("click", async (evt) => {
    evt.preventDefault();
    evt.stopPropagation();
    try {
      await navigator.clipboard.writeText(yamlBody);
      copyBtn.setText("Copied!");
      new Notice("Sanitized Compose YAML copied to clipboard.");
      window.setTimeout(() => copyBtn.setText("Copy YAML"), 1800);
    } catch {
      new Notice("Failed to copy YAML to clipboard.");
    }
  });

  // Read-only YAML body
  const pre = wrapper.createEl("pre");
  pre.style.margin = "0";
  pre.style.padding = "12px";
  pre.style.overflowX = "auto";
  pre.style.userSelect = "text";

  const code = pre.createEl("code", { cls: "language-yaml" });
  code.setText(yamlBody);
}