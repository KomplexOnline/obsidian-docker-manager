import { App, TFile, TFolder, normalizePath } from "obsidian";

interface TopologyStackNode {
  filePath: string;
  host: string;
  hostIp: string;
  stackName: string;
  status: string;
  ragStatus: string;
  ports: string[];
  networks: string[];
  bindMounts: string[];
  hardwareDevices: string[];
}

interface CanvasNode {
  id: string;
  type: "group" | "file" | "text";
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
  label?: string;
  file?: string;
  text?: string;
}

interface CanvasEdge {
  id: string;
  fromNode: string;
  fromSide: "top" | "right" | "bottom" | "left";
  toNode: string;
  toSide: "top" | "right" | "bottom" | "left";
  color?: string;
  label?: string;
}

const IGNORED_DEFAULT_NETWORKS = new Set([
  "bridge",
  "host",
  "none",
  "default",
  "ingress",
]);

export class TopologyGenerator {
  constructor(private app: App) {}

  /**
   * Generates both `Docker/Dashboards/Fleet-Topology.canvas` (framed section layout)
   * and `Docker/Dashboards/Fleet-Topology.md` (Mermaid flowchart + hardware passthrough audit).
   */
  public async generateFleetTopology(targetFolder: string): Promise<{
    canvasPath: string;
    markdownPath: string;
    stackCount: number;
    edgeCount: number;
  }> {
    const stacks = this.collectStacksFromVault(targetFolder);
    const dashboardsFolder = normalizePath(`${targetFolder}/Dashboards`);
    await this.ensureFolderExists(targetFolder);
    await this.ensureFolderExists(dashboardsFolder);

    const canvasPath = normalizePath(`${dashboardsFolder}/Fleet-Topology.canvas`);
    const markdownPath = normalizePath(`${dashboardsFolder}/Fleet-Topology.md`);

    const { jsonContent, edgeCount } = this.buildObsidianCanvas(stacks);
    const mdContent = this.buildMermaidTopologyMarkdown(stacks);

    await this.upsertFile(canvasPath, jsonContent);
    await this.upsertFile(markdownPath, mdContent);

    return {
      canvasPath,
      markdownPath,
      stackCount: stacks.length,
      edgeCount,
    };
  }

  private collectStacksFromVault(targetFolder: string): TopologyStackNode[] {
    const normalizedPrefix = normalizePath(targetFolder) + "/";
    const nodes: TopologyStackNode[] = [];

    for (const file of this.app.vault.getMarkdownFiles()) {
      if (!file.path.startsWith(normalizedPrefix)) continue;
      if (file.path.includes("/_docker-history/")) continue;

      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (fm?.type !== "docker-stack") continue;

      nodes.push({
        filePath: file.path,
        host: String(fm.host || file.parent?.name || "Unknown").trim(),
        hostIp: String(fm.host_ip || "").trim(),
        stackName: String(fm.stack_name || file.basename).trim(),
        status: String(fm.status || "running").trim().toLowerCase(),
        ragStatus: String(fm.rag_status || "green").trim().toLowerCase(),
        ports: this.toStringArray(fm.ports),
        networks: this.toStringArray(fm.networks),
        bindMounts: this.toStringArray(fm.bind_mounts),
        hardwareDevices: this.toStringArray(fm.hardware_devices),
      });
    }

    return nodes.sort((a, b) => {
      const hostCmp = a.host.localeCompare(b.host, undefined, {
        sensitivity: "base",
      });
      if (hostCmp !== 0) return hostCmp;
      return a.stackName.localeCompare(b.stackName, undefined, {
        sensitivity: "base",
      });
    });
  }

  private buildObsidianCanvas(stacks: TopologyStackNode[]): {
    jsonContent: string;
    edgeCount: number;
  } {
    const nodes: CanvasNode[] = [];
    const edges: CanvasEdge[] = [];

    // Card & cluster sizing
    const cardWidth = 310;
    const cardHeight = 152;
    const padX = 24;
    const padTop = 52;
    const padBottom = 24;
    const innerGapX = 28;
    const innerGapY = 24;

    // Outer section frame padding & spacing
    const framePadX = 48;
    const framePadTop = 76;     // Leaves room inside the outer frame for inner group header pills
    const framePadBottom = 40;
    const rowGapY = 96;          // Vertical gap between rows inside a section frame
    const sectionGapY = 130;     // Vertical gap between outer frames
    const connectedGapX = 330;   // Horizontal gap for connector labels ("multi-host counterpart", "net: ...")
    const standaloneGapX = 96;   // Horizontal gap between standalone host boxes

    const placedKeys = new Set<string>(); // `host::stackName`
    const groupIdByStackKey = new Map<string, string>();
    const keyOf = (s: TopologyStackNode) => `${s.host}::${s.stackName}`;

    const createHostClusterBox = (
      groupId: string,
      hostName: string,
      subtitle: string,
      members: TopologyStackNode[],
      originX: number,
      originY: number,
      cols: number
    ): { width: number; height: number; groupId: string } => {
      const effectiveCols = Math.min(cols, Math.max(1, members.length));
      const rows = Math.max(1, Math.ceil(members.length / effectiveCols));
      const width =
        padX * 2 +
        effectiveCols * cardWidth +
        Math.max(0, effectiveCols - 1) * innerGapX;
      const height =
        padTop +
        padBottom +
        rows * cardHeight +
        Math.max(0, rows - 1) * innerGapY;

      nodes.push({
        id: groupId,
        type: "group",
        x: originX,
        y: originY,
        width,
        height,
        color: this.getHostCanvasColor(hostName),
        label: `🖥️ ${hostName} — ${subtitle}`,
      });

      members.forEach((m, idx) => {
        const col = idx % effectiveCols;
        const row = Math.floor(idx / effectiveCols);
        const cardId = `card-${this.slugify(m.host)}-${this.slugify(m.stackName)}-${idx}`;
        const k = keyOf(m);
        placedKeys.add(k);
        groupIdByStackKey.set(k, groupId);

        nodes.push({
          id: cardId,
          type: "file",
          file: m.filePath,
          x: originX + padX + col * (cardWidth + innerGapX),
          y: originY + padTop + row * (cardHeight + innerGapY),
          width: cardWidth,
          height: cardHeight,
          color: this.getRagCanvasColor(m.ragStatus),
        });
      });

      return { width, height, groupId };
    };

    let cursorY = 0;

    // -----------------------------------------------------------------------
    // SECTION 1: "Multi Host Counterpart" Outer Frame
    // -----------------------------------------------------------------------
    const byStackNameLower = new Map<string, TopologyStackNode[]>();
    for (const s of stacks) {
      const lower = s.stackName.toLowerCase();
      const list = byStackNameLower.get(lower) || [];
      list.push(s);
      byStackNameLower.set(lower, list);
    }

    const replicaRows = Array.from(byStackNameLower.entries())
      .filter(([, list]) => {
        const distinctHosts = new Set(list.map((i) => i.host.toLowerCase()));
        return distinctHosts.size > 1;
      })
      .sort(([a], [b]) => a.localeCompare(b));

    if (replicaRows.length > 0) {
      const frameTopY = cursorY;
      let innerY = frameTopY + framePadTop;
      let maxRowRightX = framePadX;

      for (const [stackLower, instances] of replicaRows) {
        const sortedInstances = [...instances].sort((a, b) =>
          a.host.localeCompare(b.host, undefined, { sensitivity: "base" })
        );

        let rowX = framePadX;
        let maxRowHeight = 0;
        const rowGroupIds: string[] = [];

        sortedInstances.forEach((inst, idx) => {
          const gid = `grp-replica-${this.slugify(stackLower)}-${this.slugify(inst.host)}-${idx}`;
          const box = createHostClusterBox(
            gid,
            inst.host,
            inst.stackName,
            [inst],
            rowX,
            innerY,
            1
          );
          rowGroupIds.push(gid);
          rowX += box.width + connectedGapX;
          maxRowHeight = Math.max(maxRowHeight, box.height);
        });

        const rowActualRight = rowX - connectedGapX;
        maxRowRightX = Math.max(maxRowRightX, rowActualRight);

        for (let i = 0; i < rowGroupIds.length - 1; i++) {
          edges.push({
            id: `edge-replica-${this.slugify(stackLower)}-${i}`,
            fromNode: rowGroupIds[i],
            fromSide: "right",
            toNode: rowGroupIds[i + 1],
            toSide: "left",
            color: "6",
            label: "multi-host counterpart",
          });
        }

        if (maxRowHeight > 0) {
          innerY += maxRowHeight + rowGapY;
        }
      }

      const frameHeight = innerY - rowGapY + framePadBottom - frameTopY;
      const frameWidth = maxRowRightX + framePadX;

      nodes.unshift({
        id: "frame-multi-host-counterpart",
        type: "group",
        x: 0,
        y: frameTopY,
        width: frameWidth,
        height: frameHeight,
        label: "Multi Host Counterpart",
      });

      cursorY = frameTopY + frameHeight + sectionGapY;
    }

    // -----------------------------------------------------------------------
    // SECTION 2: "Same Network" Outer Frame
    // -----------------------------------------------------------------------
    const byHost = new Map<string, TopologyStackNode[]>();
    for (const s of stacks) {
      const list = byHost.get(s.host) || [];
      list.push(s);
      byHost.set(s.host, list);
    }

    const sortedHosts = Array.from(byHost.entries()).sort(([a], [b]) =>
      a.localeCompare(b, undefined, { sensitivity: "base" })
    );

    const networkHubRows: Array<{
      hostName: string;
      netName: string;
      hub: TopologyStackNode;
      targets: TopologyStackNode[];
    }> = [];

    for (const [hostName, hostStacks] of sortedHosts) {
      const networkMembers = new Map<string, TopologyStackNode[]>();

      for (const s of hostStacks) {
        for (const net of s.networks) {
          const cleanNet = net.trim();
          if (!cleanNet || IGNORED_DEFAULT_NETWORKS.has(cleanNet.toLowerCase())) {
            continue;
          }
          const list = networkMembers.get(cleanNet) || [];
          list.push(s);
          networkMembers.set(cleanNet, list);
        }
      }

      for (const [netName, members] of networkMembers.entries()) {
        if (members.length < 2) continue;

        const hub =
          members.find((m) =>
            /authentik|traefik|nginx|caddy|npm|swag|pangolin|cloudflared/i.test(
              m.stackName
            )
          ) ||
          members.find((m) =>
            netName.toLowerCase().includes(m.stackName.toLowerCase())
          ) ||
          members[0];

        const targets = members.filter(
          (m) => m.stackName !== hub.stackName && !placedKeys.has(keyOf(m))
        );
        if (targets.length === 0) continue;

        networkHubRows.push({ hostName, netName, hub, targets });
      }
    }

    if (networkHubRows.length > 0) {
      const frameTopY = cursorY;
      let innerY = frameTopY + framePadTop;
      let maxRowRightX = framePadX;
      let placedAnyRow = false;

      for (const { hostName, netName, hub, targets } of networkHubRows) {
        const unplacedTargets = targets.filter((t) => !placedKeys.has(keyOf(t)));
        if (unplacedTargets.length === 0) continue;

        placedAnyRow = true;
        let hubBoxId = groupIdByStackKey.get(keyOf(hub));
        let rowMaxH = 0;
        let targetStartX = framePadX;

        if (!placedKeys.has(keyOf(hub))) {
          const hubBox = createHostClusterBox(
            `grp-hub-${this.slugify(hostName)}-${this.slugify(hub.stackName)}-${this.slugify(netName)}`,
            hostName,
            hub.stackName,
            [hub],
            framePadX,
            innerY,
            1
          );
          hubBoxId = hubBox.groupId;
          rowMaxH = Math.max(rowMaxH, hubBox.height);
          targetStartX = framePadX + hubBox.width + connectedGapX;
        } else {
          targetStartX = framePadX + cardWidth + padX * 2 + connectedGapX;
        }

        const targetLabel =
          unplacedTargets.length <= 3
            ? unplacedTargets.map((t) => t.stackName).join(", ")
            : `${netName} (${unplacedTargets.length} services)`;

        const targetBox = createHostClusterBox(
          `grp-targets-${this.slugify(hostName)}-${this.slugify(netName)}`,
          hostName,
          targetLabel,
          unplacedTargets,
          targetStartX,
          innerY,
          Math.min(3, unplacedTargets.length)
        );
        rowMaxH = Math.max(rowMaxH, targetBox.height);
        maxRowRightX = Math.max(maxRowRightX, targetStartX + targetBox.width);

        if (hubBoxId) {
          edges.push({
            id: `edge-net-${this.slugify(hostName)}-${this.slugify(netName)}`,
            fromNode: hubBoxId,
            fromSide: "right",
            toNode: targetBox.groupId,
            toSide: "left",
            color: "5",
            label: `net: ${netName}`,
          });
        }

        innerY += rowMaxH + rowGapY;
      }

      if (placedAnyRow) {
        const frameHeight = innerY - rowGapY + framePadBottom - frameTopY;
        const frameWidth = maxRowRightX + framePadX;

        nodes.unshift({
          id: "frame-same-network",
          type: "group",
          x: 0,
          y: frameTopY,
          width: frameWidth,
          height: frameHeight,
          label: "Same Network",
        });

        cursorY = frameTopY + frameHeight + sectionGapY;
      }
    }

    // -----------------------------------------------------------------------
    // SECTION 3: Standalone Host Services Row (Aligned Horizontally Below)
    // -----------------------------------------------------------------------
    const standaloneGroups = sortedHosts
      .map(([hostName, hostStacks]) => ({
        hostName,
        remaining: hostStacks.filter((s) => !placedKeys.has(keyOf(s))),
      }))
      .filter((g) => g.remaining.length > 0);

    if (standaloneGroups.length > 0) {
      let standaloneX = 0;
      for (const { hostName, remaining } of standaloneGroups) {
        const box = createHostClusterBox(
          `grp-standalone-${this.slugify(hostName)}`,
          hostName,
          `Standalone Services (${remaining.length})`,
          remaining,
          standaloneX,
          cursorY,
          2
        );
        standaloneX += box.width + standaloneGapX;
      }
    }

    return {
      jsonContent: JSON.stringify({ nodes, edges }, null, 2),
      edgeCount: edges.length,
    };
  }

  private buildMermaidTopologyMarkdown(stacks: TopologyStackNode[]): string {
    const nowIso = new Date().toISOString();
    const lines: string[] = [
      "---",
      "type: docker-topology",
      `last_generated: "${nowIso}"`,
      `total_stacks: ${stacks.length}`,
      "---",
      "",
      "# Docker Fleet Network & Service Topology",
      "",
      "> Interactive visual canvas: [[Fleet-Topology.canvas]]",
      "",
      "## 1. Fleet Architecture & Shared Networks",
      "",
      "```mermaid",
      "flowchart LR",
      "  classDef ragGreen fill:#10b98122,stroke:#10b981,stroke-width:2px;",
      "  classDef ragAmber fill:#f59e0b22,stroke:#f59e0b,stroke-width:2px;",
      "  classDef ragRed fill:#ef444422,stroke:#ef4444,stroke-width:2px;",
      "",
    ];

    const byHost = new Map<string, TopologyStackNode[]>();
    for (const s of stacks) {
      const list = byHost.get(s.host) || [];
      list.push(s);
      byHost.set(s.host, list);
    }

    const mermaidIdMap = new Map<string, string>();

    for (const [hostName, hostStacks] of byHost.entries()) {
      const subId = `host_${this.slugify(hostName)}`;
      const hostIp = hostStacks.find((s) => s.hostIp)?.hostIp;
      const subLabel = hostIp ? `${hostName} (${hostIp})` : hostName;
      lines.push(`  subgraph ${subId}["${subLabel}"]`);

      for (const s of hostStacks) {
        const nodeId = `n_${this.slugify(hostName)}_${this.slugify(s.stackName)}`;
        mermaidIdMap.set(`${hostName}::${s.stackName}`, nodeId);

        const portSummary =
          s.ports.length > 0 ? `<br/>Ports: ${s.ports.slice(0, 3).join(", ")}` : "";
        const hwSummary =
          s.hardwareDevices.length > 0
            ? `<br/>HW: ${s.hardwareDevices.join(", ")}`
            : "";
        const ragClass =
          s.ragStatus === "red"
            ? "ragRed"
            : s.ragStatus === "amber"
            ? "ragAmber"
            : "ragGreen";

        lines.push(
          `    ${nodeId}["<b>${s.stackName}</b> (${s.status})${portSummary}${hwSummary}"]:::${ragClass}`
        );
      }

      lines.push("  end");
      lines.push("");
    }

    const emittedEdges = new Set<string>();
    for (const [hostName, hostStacks] of byHost.entries()) {
      const netGroups = new Map<string, TopologyStackNode[]>();
      for (const s of hostStacks) {
        for (const net of s.networks) {
          const clean = net.trim();
          if (!clean || IGNORED_DEFAULT_NETWORKS.has(clean.toLowerCase())) continue;
          const list = netGroups.get(clean) || [];
          list.push(s);
          netGroups.set(clean, list);
        }
      }

      for (const [netName, members] of netGroups.entries()) {
        if (members.length < 2) continue;
        const hub =
          members.find((m) =>
            /authentik|traefik|nginx|caddy|npm|swag|pangolin|cloudflared/i.test(
              m.stackName
            )
          ) || members[0];
        const hubId = mermaidIdMap.get(`${hostName}::${hub.stackName}`);
        if (!hubId) continue;

        for (const peer of members) {
          if (peer.stackName === hub.stackName) continue;
          const peerId = mermaidIdMap.get(`${hostName}::${peer.stackName}`);
          if (!peerId) continue;

          const key = `${hubId}->${peerId}:${netName}`;
          if (emittedEdges.has(key)) continue;
          emittedEdges.add(key);

          lines.push(`  ${hubId} -. "${netName}" .- ${peerId}`);
        }
      }
    }

    lines.push("```");
    lines.push("");

    lines.push("## 2. Hardware Passthrough & Node-Pinned Dependencies");
    lines.push("");
    const hwStacks = stacks.filter((s) => s.hardwareDevices.length > 0);
    if (hwStacks.length === 0) {
      lines.push(
        "*No hardware devices (`/dev/dri`, GPUs, USB dongles, or `/dev/net/tun`) detected across synced stacks.*"
      );
    } else {
      lines.push("| Host | Stack | Hardware Devices | Migration Note |");
      lines.push("| :--- | :--- | :--- | :--- |");
      for (const hs of hwStacks) {
        lines.push(
          `| **${hs.host}** | [[${hs.stackName}]] | \`${hs.hardwareDevices.join("`, `")}\` | Node-pinned hardware dependency |`
        );
      }
    }
    lines.push("");

    lines.push("## 3. Host Storage & Bind-Mount Inventory");
    lines.push("");
    lines.push("| Host | Stack | Bind Mounts | Custom Networks |");
    lines.push("| :--- | :--- | :--- | :--- |");
    for (const s of stacks) {
      const mountsText =
        s.bindMounts.length > 0
          ? s.bindMounts.map((m) => `\`${m}\``).join(", ")
          : "—";
      const customNets = s.networks.filter(
        (n) => !IGNORED_DEFAULT_NETWORKS.has(n.toLowerCase())
      );
      const netsText =
        customNets.length > 0 ? customNets.map((n) => `\`${n}\``).join(", ") : "—";
      lines.push(
        `| **${s.host}** | [[${s.stackName}]] | ${mountsText} | ${netsText} |`
      );
    }
    lines.push("");

    return lines.join("\n");
  }

  private getHostCanvasColor(hostName: string): string {
    const lower = hostName.toLowerCase();
    if (lower === "olympus") return "6"; // Purple
    if (lower === "asgard") return "5";  // Cyan
    if (lower === "cyborg") return "4";  // Green
    if (lower.includes("win") || lower.includes("alienware")) return "2"; // Orange
    let hash = 0;
    for (let i = 0; i < lower.length; i++) {
      hash = (hash * 31 + lower.charCodeAt(i)) >>> 0;
    }
    const palette = ["6", "5", "4", "2", "3"];
    return palette[hash % palette.length];
  }

  private getRagCanvasColor(ragStatus: string): string {
    if (ragStatus === "red") return "1";   // Red
    if (ragStatus === "amber") return "3"; // Yellow/Amber
    return "4";                            // Green
  }

  private slugify(input: string): string {
    return input.replace(/[^a-zA-Z0-9_-]/g, "_");
  }

  private toStringArray(val: unknown): string[] {
    if (!Array.isArray(val)) return [];
    return val.map((item) => String(item).trim()).filter(Boolean);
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