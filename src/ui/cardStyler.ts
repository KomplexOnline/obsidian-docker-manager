import { App, TFile } from "obsidian";

export interface CardFilterState {
  host: string;   // "all" or lowercase host name
  rag: string;    // "all" | "red" | "amber" | "green"
  status: string; // "all" | "running" | "exited" | "partial" | "degraded"
}

interface PortOwnerEntry {
  port: string;
  stackName: string;
  status: string;
}

interface VaultStackRecord {
  file: TFile;
  stackName: string;
  host: string;
  hostLower: string;
  ragStatus: string;
  description: string;
  status: string;
  ports: string[];
}

export class DockerCardStyler {
  private observer: MutationObserver | null = null;
  private rafScheduled = false;
  private filterState: CardFilterState = {
    host: "all",
    rag: "all",
    status: "all",
  };

  constructor(
    private app: App,
    private isProEnabled: () => boolean
  ) {}

  public start(): void {
    this.decorateAllVisibleCards();

    this.observer = new MutationObserver(() => {
      if (!this.rafScheduled) {
        this.rafScheduled = true;
        window.requestAnimationFrame(() => {
          this.rafScheduled = false;
          this.decorateAllVisibleCards();
        });
      }
    });

    this.observer.observe(document.body, {
      childList: true,
      subtree: true,
    });
  }

  public stop(): void {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    document
      .querySelectorAll(
        ".dfm-filter-toolbar, .dfm-ports-summary-card, .dfm-filtered-grid"
      )
      .forEach((el) => el.remove());
    document
      .querySelectorAll(".bases-cards-container.dfm-hidden-by-filter")
      .forEach((el) => el.classList.remove("dfm-hidden-by-filter"));
  }

  private decorateAllVisibleCards(): void {
    const cardContainers = document.querySelectorAll<HTMLElement>(
      ".bases-cards-container"
    );

    cardContainers.forEach((cardsContainer) => {
      const parentWrapper = cardsContainer.parentElement;
      if (!parentWrapper) return;

      const cards =
        cardsContainer.querySelectorAll<HTMLElement>(".bases-cards-item");

      const allStacks = this.getAllVaultStacks();
      if (allStacks.length === 0) return;

      let dockerCardCount = 0;
      cards.forEach((card) => {
        if (this.decorateSingleCard(card)) {
          dockerCardCount++;
        }
      });

      const hasFilteredGrid = Boolean(
        parentWrapper.querySelector(":scope > .dfm-filtered-grid")
      );
      if (dockerCardCount === 0 && !hasFilteredGrid) {
        return;
      }

      if (!this.isProEnabled()) {
        parentWrapper
          .querySelectorAll(
            ":scope > .dfm-filter-toolbar, :scope > .dfm-ports-summary-card, :scope > .dfm-filtered-grid"
          )
          .forEach((el) => el.remove());
        cardsContainer.classList.remove("dfm-hidden-by-filter");
        return;
      }

      const discoveredHosts = new Map<string, string>();
      for (const s of allStacks) {
        if (s.host) {
          discoveredHosts.set(s.hostLower, s.host);
        }
      }
      const sortedHosts = Array.from(discoveredHosts.values()).sort();

      const matchingStacks = allStacks.filter((s) => {
        const matchHost =
          this.filterState.host === "all" || s.hostLower === this.filterState.host;
        const matchRag =
          this.filterState.rag === "all" || s.ragStatus === this.filterState.rag;
        const matchStatus =
          this.filterState.status === "all" ||
          s.status === this.filterState.status ||
          (this.filterState.status === "exited" && s.status === "degraded");
        return matchHost && matchRag && matchStatus;
      });

      this.renderOrUpdateFilterToolbar(
        parentWrapper,
        cardsContainer,
        sortedHosts,
        matchingStacks.length,
        allStacks.length
      );

      this.renderOrUpdatePortsSummaryCard(
        parentWrapper,
        cardsContainer,
        discoveredHosts,
        allStacks
      );

      this.renderOrToggleFilteredGrid(
        parentWrapper,
        cardsContainer,
        matchingStacks
      );
    });
  }

  private getAllVaultStacks(): VaultStackRecord[] {
    const records: VaultStackRecord[] = [];

    for (const file of this.app.vault.getMarkdownFiles()) {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (fm?.type !== "docker-stack") continue;

      const host = String(fm.host || "").trim();
      const stackName = String(fm.stack_name || file.basename).trim();
      const ragStatus = String(fm.rag_status || "green").trim().toLowerCase();
      const status = String(fm.status || "running").trim().toLowerCase();
      const description =
        typeof fm.description === "string" ? fm.description.trim() : "";
      const ports: string[] = Array.isArray(fm.ports)
        ? fm.ports.map((p) => String(p).trim()).filter(Boolean)
        : [];

      records.push({
        file,
        stackName,
        host,
        hostLower: host.toLowerCase(),
        ragStatus,
        description,
        status,
        ports,
      });
    }

    return records.sort((a, b) =>
      a.stackName.localeCompare(b.stackName, undefined, { sensitivity: "base" })
    );
  }

  private decorateSingleCard(card: HTMLElement): boolean {
    const propBlocks = card.querySelectorAll<HTMLElement>(
      ".bases-cards-property"
    );
    if (propBlocks.length === 0) {
      return false;
    }

    let isDockerCard = false;
    let ragValue = "";

    propBlocks.forEach((propEl) => {
      const labelEl = propEl.querySelector<HTMLElement>(".bases-cards-label");
      const valueEl = propEl.querySelector<HTMLElement>(
        ".bases-cards-line, .bases-cards-value"
      );
      if (!labelEl || !valueEl) return;

      const label = labelEl.textContent?.trim().toLowerCase() || "";
      const rawText = valueEl.textContent?.trim() || "";
      const lowerText = rawText.toLowerCase();

      if (label === "rag_status" || label === "rag status") {
        isDockerCard = true;
        if (
          lowerText === "red" ||
          lowerText === "amber" ||
          lowerText === "green"
        ) {
          ragValue = lowerText;
          this.applyBadge(
            valueEl,
            rawText.toUpperCase(),
            `dfm-pill dfm-pill-rag-${lowerText}`
          );
        }
      } else if (label === "host") {
        isDockerCard = true;
        if (rawText && rawText !== "—") {
          const paletteIdx = this.hashHostIndex(lowerText, 5);
          this.applyBadge(
            valueEl,
            rawText,
            `dfm-host-pill dfm-host-${paletteIdx}`
          );
        }
      } else if (label === "status") {
        if (
          lowerText === "running" ||
          lowerText === "exited" ||
          lowerText === "degraded" ||
          lowerText === "partial"
        ) {
          isDockerCard = true;
          this.applyBadge(
            valueEl,
            rawText.toUpperCase(),
            `dfm-pill dfm-pill-status-${lowerText}`
          );
        }
      } else if (label === "ports") {
        if (
          rawText &&
          rawText !== "—" &&
          !valueEl.querySelector(".dfm-port-chip")
        ) {
          const tokens = rawText.split(/\s+/).filter(Boolean);
          if (tokens.length > 0 && tokens.some((t) => t.includes("/"))) {
            valueEl.empty();
            for (const token of tokens) {
              const chip = valueEl.createSpan({ cls: "dfm-port-chip" });
              chip.setText(token);
            }
          }
        }
      }
    });

    if (isDockerCard) {
      card.classList.add("dfm-card");
      if (ragValue) card.setAttribute("data-dfm-rag", ragValue);
      else card.removeAttribute("data-dfm-rag");
    }

    return isDockerCard;
  }

  private renderOrUpdateFilterToolbar(
    parentWrapper: HTMLElement,
    cardsContainer: HTMLElement,
    hosts: string[],
    shownCount: number,
    totalCount: number
  ): void {
    let toolbar = parentWrapper.querySelector<HTMLElement>(
      ":scope > .dfm-filter-toolbar"
    );
    const signature = `${hosts.join(",")}|${this.filterState.host}|${this.filterState.rag}|${this.filterState.status}`;

    if (toolbar && toolbar.getAttribute("data-dfm-sig") === signature) {
      const countEl = toolbar.querySelector<HTMLElement>(".dfm-filter-count");
      if (countEl) {
        countEl.setText(
          shownCount === totalCount
            ? `${totalCount} stacks`
            : `Showing ${shownCount} of ${totalCount}`
        );
      }
      return;
    }

    if (!toolbar) {
      toolbar = document.createElement("div");
      toolbar.className = "dfm-filter-toolbar";
      parentWrapper.insertBefore(toolbar, cardsContainer);
    }

    toolbar.setAttribute("data-dfm-sig", signature);
    toolbar.empty();

    const hostGroup = toolbar.createDiv({ cls: "dfm-filter-group" });
    hostGroup.createSpan({ cls: "dfm-filter-group-label", text: "Server:" });
    this.createFilterButton(
      hostGroup,
      "All",
      "all",
      this.filterState.host,
      (val) => {
        this.filterState.host = val;
        this.decorateAllVisibleCards();
      }
    );
    for (const h of hosts) {
      this.createFilterButton(
        hostGroup,
        h,
        h.toLowerCase(),
        this.filterState.host,
        (val) => {
          this.filterState.host = val;
          this.decorateAllVisibleCards();
        }
      );
    }

    const ragGroup = toolbar.createDiv({ cls: "dfm-filter-group" });
    ragGroup.createSpan({ cls: "dfm-filter-group-label", text: "RAG:" });
    for (const ragOpt of ["all", "red", "amber", "green"]) {
      const label = ragOpt === "all" ? "All" : ragOpt.toUpperCase();
      this.createFilterButton(
        ragGroup,
        label,
        ragOpt,
        this.filterState.rag,
        (val) => {
          this.filterState.rag = val;
          this.decorateAllVisibleCards();
        },
        ragOpt !== "all" ? `dfm-filter-rag-${ragOpt}` : undefined
      );
    }

    const statusGroup = toolbar.createDiv({ cls: "dfm-filter-group" });
    statusGroup.createSpan({ cls: "dfm-filter-group-label", text: "Status:" });
    for (const stOpt of ["all", "running", "exited", "partial"]) {
      const label =
        stOpt === "all" ? "All" : stOpt.charAt(0).toUpperCase() + stOpt.slice(1);
      this.createFilterButton(
        statusGroup,
        label,
        stOpt,
        this.filterState.status,
        (val) => {
          this.filterState.status = val;
          this.decorateAllVisibleCards();
        }
      );
    }

    const actions = toolbar.createDiv({ cls: "dfm-filter-actions" });
    const countEl = actions.createSpan({ cls: "dfm-filter-count" });
    countEl.setText(
      shownCount === totalCount
        ? `${totalCount} stacks`
        : `Showing ${shownCount} of ${totalCount}`
    );

    const isFiltered =
      this.filterState.host !== "all" ||
      this.filterState.rag !== "all" ||
      this.filterState.status !== "all";

    if (isFiltered) {
      const resetBtn = actions.createEl("button", {
        text: "Reset",
        cls: "dfm-filter-reset-btn",
      });
      resetBtn.addEventListener("click", (e) => {
        e.preventDefault();
        this.filterState = { host: "all", rag: "all", status: "all" };
        this.decorateAllVisibleCards();
      });
    }
  }

  private renderOrUpdatePortsSummaryCard(
    parentWrapper: HTMLElement,
    cardsContainer: HTMLElement,
    discoveredHosts: Map<string, string>,
    allStacks: VaultStackRecord[]
  ): void {
    const existingPanel = parentWrapper.querySelector<HTMLElement>(
      ":scope > .dfm-ports-summary-card"
    );

    if (this.filterState.host === "all") {
      existingPanel?.remove();
      return;
    }

    const hostDisplayName =
      discoveredHosts.get(this.filterState.host) || this.filterState.host;

    const portEntries: PortOwnerEntry[] = [];
    for (const s of allStacks) {
      if (s.hostLower !== this.filterState.host) continue;
      for (const port of s.ports) {
        portEntries.push({
          port,
          stackName: s.stackName,
          status: s.status,
        });
      }
    }

    portEntries.sort((a, b) => {
      const numA = Number.parseInt(a.port.split(":")[0], 10) || 99999;
      const numB = Number.parseInt(b.port.split(":")[0], 10) || 99999;
      return numA - numB;
    });

    const panel = existingPanel || document.createElement("div");
    if (!existingPanel) {
      panel.className = "dfm-ports-summary-card";
      parentWrapper.insertBefore(panel, cardsContainer);
    }

    const sig = `${this.filterState.host}|${portEntries
      .map((p) => `${p.port}:${p.stackName}:${p.status}`)
      .join(",")}`;
    if (panel.getAttribute("data-dfm-ports-sig") === sig) {
      return;
    }
    panel.setAttribute("data-dfm-ports-sig", sig);
    panel.empty();

    const header = panel.createDiv({ cls: "dfm-ports-summary-header" });
    const paletteIdx = this.hashHostIndex(this.filterState.host, 5);
    header.createSpan({
      text: hostDisplayName,
      cls: `dfm-host-pill dfm-host-${paletteIdx}`,
    });
    header.createEl("strong", {
      text: `Ports in Use (${portEntries.length})`,
    });

    if (portEntries.length === 0) {
      const emptyMsg = panel.createSpan({
        text: "No published host ports detected on this server.",
        cls: "dfm-ports-empty",
      });
      emptyMsg.style.fontSize = "0.84em";
      emptyMsg.style.color = "var(--text-muted)";
      return;
    }

    const grid = panel.createDiv({ cls: "dfm-ports-summary-grid" });
    for (const entry of portEntries) {
      const badge = grid.createDiv({ cls: "dfm-port-owner-badge" });
      if (entry.status === "exited" || entry.status === "degraded") {
        badge.classList.add("is-stopped");
      }

      const portSpan = badge.createSpan({ cls: "dfm-port-num" });
      portSpan.setText(entry.port);

      const stackSpan = badge.createSpan({ cls: "dfm-port-stack" });
      stackSpan.setText(entry.stackName);
    }
  }

  /**
   * Renders our own isolated `.dfm-custom-*` card classes when filtered so Obsidian's
   * native `.bases-cards-*` absolute-positioning CSS never collides with card rows.
   */
  private renderOrToggleFilteredGrid(
    parentWrapper: HTMLElement,
    cardsContainer: HTMLElement,
    matchingStacks: VaultStackRecord[]
  ): void {
    const isFiltered =
      this.filterState.host !== "all" ||
      this.filterState.rag !== "all" ||
      this.filterState.status !== "all";

    const existingGrid = parentWrapper.querySelector<HTMLElement>(
      ":scope > .dfm-filtered-grid"
    );

    if (!isFiltered) {
      existingGrid?.remove();
      cardsContainer.classList.remove("dfm-hidden-by-filter");
      return;
    }

    cardsContainer.classList.add("dfm-hidden-by-filter");

    const grid = existingGrid || document.createElement("div");
    if (!existingGrid) {
      grid.className = "dfm-filtered-grid";
      parentWrapper.insertBefore(grid, cardsContainer);
    }

    const sig = matchingStacks
      .map(
        (s) =>
          `${s.file.path}:${s.ragStatus}:${s.status}:${s.ports.join(",")}:${s.description}`
      )
      .join("|");
    if (grid.getAttribute("data-dfm-grid-sig") === sig) {
      return;
    }
    grid.setAttribute("data-dfm-grid-sig", sig);
    grid.empty();

    if (matchingStacks.length === 0) {
      const emptyBox = grid.createDiv({ cls: "dfm-filtered-empty" });
      emptyBox.setText("No stacks match the selected filters.");
      return;
    }

    for (const stack of matchingStacks) {
      const card = grid.createDiv({ cls: "dfm-custom-card" });
      card.setAttribute("data-dfm-rag", stack.ragStatus);

      // Clickable stack title
      const titleEl = card.createDiv({ cls: "dfm-custom-card-title" });
      titleEl.setText(stack.stackName);
      titleEl.addEventListener("click", (e) => {
        e.preventDefault();
        void this.app.workspace.getLeaf(false).openFile(stack.file);
      });

      // Host row
      const hostProp = card.createDiv({ cls: "dfm-custom-prop" });
      hostProp.createDiv({ cls: "dfm-custom-label", text: "HOST" });
      const hostVal = hostProp.createDiv({ cls: "dfm-custom-value" });
      const paletteIdx = this.hashHostIndex(stack.hostLower, 5);
      hostVal.createSpan({
        cls: `dfm-host-pill dfm-host-${paletteIdx}`,
        text: stack.host || "—",
      });

      // RAG Status row
      const ragProp = card.createDiv({ cls: "dfm-custom-prop" });
      ragProp.createDiv({ cls: "dfm-custom-label", text: "RAG_STATUS" });
      const ragVal = ragProp.createDiv({ cls: "dfm-custom-value" });
      ragVal.createSpan({
        cls: `dfm-pill dfm-pill-rag-${stack.ragStatus}`,
        text: stack.ragStatus.toUpperCase(),
      });

      // Description row
      const descProp = card.createDiv({ cls: "dfm-custom-prop" });
      descProp.createDiv({ cls: "dfm-custom-label", text: "DESCRIPTION" });
      const descVal = descProp.createDiv({
        cls: "dfm-custom-value dfm-custom-desc",
      });
      descVal.setText(stack.description || "—");

      // Runtime Status row
      const statusProp = card.createDiv({ cls: "dfm-custom-prop" });
      statusProp.createDiv({ cls: "dfm-custom-label", text: "STATUS" });
      const statusVal = statusProp.createDiv({ cls: "dfm-custom-value" });
      statusVal.createSpan({
        cls: `dfm-pill dfm-pill-status-${stack.status}`,
        text: stack.status.toUpperCase(),
      });

      // Ports row
      const portsProp = card.createDiv({ cls: "dfm-custom-prop" });
      portsProp.createDiv({ cls: "dfm-custom-label", text: "PORTS" });
      const portsVal = portsProp.createDiv({
        cls: "dfm-custom-value dfm-custom-ports-wrap",
      });
      if (stack.ports.length === 0) {
        portsVal.setText("—");
      } else {
        for (const p of stack.ports) {
          portsVal.createSpan({ cls: "dfm-port-chip", text: p });
        }
      }
    }
  }

  private createFilterButton(
    parent: HTMLElement,
    label: string,
    value: string,
    activeValue: string,
    onSelect: (val: string) => void,
    extraClass?: string
  ): void {
    const btn = parent.createEl("button", {
      text: label,
      cls: "dfm-filter-btn",
    });
    if (extraClass) btn.classList.add(extraClass);
    if (value === activeValue) btn.classList.add("is-active");

    btn.addEventListener("click", (e) => {
      e.preventDefault();
      onSelect(value);
    });
  }

  private applyBadge(
    valueEl: HTMLElement,
    displayText: string,
    className: string
  ): void {
    const existing = valueEl.querySelector<HTMLElement>("[data-dfm-styled]");
    if (
      existing &&
      existing.textContent === displayText &&
      existing.className === className
    ) {
      return;
    }
    valueEl.empty();
    const span = valueEl.createSpan({ cls: className });
    span.setAttribute("data-dfm-styled", "1");
    span.setText(displayText);
  }

  private hashHostIndex(hostName: string, modulo: number): number {
    if (hostName === "olympus") return 0;
    if (hostName === "asgard") return 1;
    if (hostName === "cyborg") return 2;
    if (hostName.includes("win") || hostName.includes("alienware")) return 3;

    let hash = 0;
    for (let i = 0; i < hostName.length; i++) {
      hash = (hash * 31 + hostName.charCodeAt(i)) >>> 0;
    }
    return hash % modulo;
  }
}