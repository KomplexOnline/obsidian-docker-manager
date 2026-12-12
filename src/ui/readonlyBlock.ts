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
  let lockLabel = "Managed by Odin Docker View — Read-Only";
  let yamlBody = source;

  if (lines.length > 0 && lines[0].startsWith("# Managed by ")) {
    lockLabel = lines[0].replace(/^#\s*/, "").trim();
    yamlBody = lines.slice(1).join("\n");
  }

  const wrapper = el.createDiv({ cls: "docker-readonly-wrapper" });

  // Header bar with lock badge + action buttons
  const header = wrapper.createDiv({ cls: "docker-readonly-header" });

  const badge = header.createSpan({ cls: "docker-readonly-badge" });
  badge.setText(`🔒 ${lockLabel}`);

  const buttonGroup = header.createDiv({ cls: "docker-readonly-actions" });

  if (onOpenHistory) {
    const historyBtn = buttonGroup.createEl("button", {
      text: "History / Diff",
      cls: "docker-readonly-history-btn",
    });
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

  copyBtn.addEventListener("click", (evt) => {
    evt.preventDefault();
    evt.stopPropagation();
    void (async () => {
      try {
        await navigator.clipboard.writeText(yamlBody);
        copyBtn.setText("Copied!");
        new Notice("Sanitized Compose YAML copied to clipboard.");
        window.setTimeout(() => copyBtn.setText("Copy YAML"), 1800);
      } catch {
        new Notice("Failed to copy YAML to clipboard.");
      }
    })();
  });

  // Read-only YAML body
  const pre = wrapper.createEl("pre", { cls: "docker-readonly-pre" });

  const code = pre.createEl("code", { cls: "language-yaml" });
  code.setText(yamlBody);
}