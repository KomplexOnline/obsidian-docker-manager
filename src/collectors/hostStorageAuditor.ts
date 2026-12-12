import { App, TFile, TFolder, normalizePath, requestUrl } from "obsidian";
import {
  HostEndpointConfig,
  HostStorageReport,
  RagStatus,
  parseEnvironmentHostMap,
} from "../types";

interface DockerDfPayload {
  Images?: Array<Record<string, unknown>>;
  Containers?: Array<Record<string, unknown>>;
  Volumes?: Array<Record<string, unknown>>;
  BuildCache?: Array<Record<string, unknown>>;
}

interface PortainerEndpointItem {
  Id?: string | number;
  id?: string | number;
  Name?: string;
  name?: string;
}

export class HostStorageAuditor {
  constructor(private app: App) {}

  /**
   * Audits `/system/df` and `/info` across all enabled endpoints, writes
   * per-host storage telemetry notes under `Docker/Servers/<Host>/_Host-Storage.md`,
   * and updates `Docker/Dashboards/Host-Storage.base` + `Host-Storage-Audit.md`.
   */
  public async auditAndWriteStorageReports(
    targetFolder: string,
    endpoints: HostEndpointConfig[],
    bloatThresholdGb = 5
  ): Promise<HostStorageReport[]> {
    const reportsByHost = new Map<string, HostStorageReport>();

    for (const ep of endpoints) {
      if (!ep.enabled) continue;

      const endpointReports = await this.collectForEndpoint(
        ep,
        bloatThresholdGb
      );

      for (const rep of endpointReports) {
        const key = rep.host.trim().toLowerCase();
        const existing = reportsByHost.get(key);
        // Prefer richer / reachable report if multiple managers touch the same host
        if (!existing || (!existing.reachable && rep.reachable) || rep.totalDiskGb > existing.totalDiskGb) {
          reportsByHost.set(key, rep);
        }
      }
    }

    const allReports = Array.from(reportsByHost.values()).sort((a, b) =>
      a.host.localeCompare(b.host, undefined, { sensitivity: "base" })
    );

    const cleanRoot = normalizePath(targetFolder || "Docker");
    const serversRoot = normalizePath(`${cleanRoot}/Servers`);
    const dashboardsRoot = normalizePath(`${cleanRoot}/Dashboards`);

    await this.ensureFolderExists(cleanRoot);
    await this.ensureFolderExists(serversRoot);
    await this.ensureFolderExists(dashboardsRoot);

    for (const rep of allReports) {
      const safeHost = this.sanitizePathSegment(rep.host);
      const hostFolder = normalizePath(`${serversRoot}/${safeHost}`);
      await this.ensureFolderExists(hostFolder);

      const notePath = normalizePath(`${hostFolder}/_Host-Storage.md`);
      await this.upsertFile(notePath, this.renderHostStorageNote(rep, bloatThresholdGb));
    }

    await this.upsertFile(
      normalizePath(`${dashboardsRoot}/Host-Storage.base`),
      this.renderHostStorageBase(serversRoot)
    );

    await this.upsertFile(
      normalizePath(`${dashboardsRoot}/Host-Storage-Audit.md`),
      this.renderSummaryMarkdown(allReports, bloatThresholdGb)
    );

    return allReports;
  }

  private async collectForEndpoint(
    ep: HostEndpointConfig,
    bloatThresholdGb: number
  ): Promise<HostStorageReport[]> {
    const baseUrl = ep.url.replace(/\/+$/, "");
    const nowIso = new Date().toISOString();

    if (ep.manager === "standalone") {
      if (ep.transport !== "http") {
        // Non-HTTP sockets (unix/pipe/ssh) require Node transport; return placeholder if unreachable via HTTP
        return [this.buildUnreachableReport(ep.name, ep, nowIso)];
      }
      const report = await this.fetchDockerEngineDf(
        ep.name,
        ep,
        `${baseUrl}/system/df`,
        `${baseUrl}/info`,
        this.buildAuthHeaders(ep),
        bloatThresholdGb,
        nowIso
      );
      return [report];
    }

    if (ep.manager === "portainer") {
      const headers = this.buildAuthHeaders(ep);
      const envMap = parseEnvironmentHostMap(
        ep.environmentHostMap || ep.dockhandEnvIds,
        ep.name
      );

      // Discover Portainer endpoints if none explicitly mapped
      const targets: Array<{ envId: string; hostName: string }> = [];
      if (envMap.size > 0) {
        for (const [envId, hostName] of envMap.entries()) {
          targets.push({ envId, hostName });
        }
      } else {
        try {
          const res = await requestUrl({
            url: `${baseUrl}/api/endpoints`,
            method: "GET",
            headers,
          });
          const list = Array.isArray(res.json)
            ? (res.json as PortainerEndpointItem[])
            : [];
          for (const item of list) {
            const id = String(item.Id ?? item.id ?? "");
            const name = String(item.Name ?? item.name ?? ep.name);
            if (id) targets.push({ envId: id, hostName: name });
          }
        } catch {
          return [this.buildUnreachableReport(ep.name, ep, nowIso)];
        }
      }

      const results: HostStorageReport[] = [];
      for (const t of targets) {
        const rep = await this.fetchDockerEngineDf(
          t.hostName,
          ep,
          `${baseUrl}/api/endpoints/${encodeURIComponent(t.envId)}/docker/system/df`,
          `${baseUrl}/api/endpoints/${encodeURIComponent(t.envId)}/docker/info`,
          headers,
          bloatThresholdGb,
          nowIso
        );
        results.push(rep);
      }
      return results;
    }

    if (ep.manager === "dockhand") {
      const headers = this.buildAuthHeaders(ep);
      const envMap = parseEnvironmentHostMap(
        ep.environmentHostMap || ep.dockhandEnvIds,
        ep.name
      );

      const targets: Array<{ envId: string; hostName: string }> = [];
      if (envMap.size > 0) {
        for (const [envId, hostName] of envMap.entries()) {
          targets.push({ envId, hostName });
        }
      } else {
        targets.push({ envId: "1", hostName: ep.name });
      }

      const results: HostStorageReport[] = [];
      for (const t of targets) {
        // Dockhand exposes Docker Engine proxy under `/api/environments/{id}/docker/system/df` or `/api/docker/system/df?environmentId=...`
        const primaryDfUrl = `${baseUrl}/api/environments/${encodeURIComponent(t.envId)}/docker/system/df`;
        const primaryInfoUrl = `${baseUrl}/api/environments/${encodeURIComponent(t.envId)}/docker/info`;

        let rep = await this.fetchDockerEngineDf(
          t.hostName,
          ep,
          primaryDfUrl,
          primaryInfoUrl,
          headers,
          bloatThresholdGb,
          nowIso
        );

        if (!rep.reachable) {
          rep = await this.fetchDockerEngineDf(
            t.hostName,
            ep,
            `${baseUrl}/api/docker/system/df?environmentId=${encodeURIComponent(t.envId)}`,
            `${baseUrl}/api/docker/info?environmentId=${encodeURIComponent(t.envId)}`,
            headers,
            bloatThresholdGb,
            nowIso
          );
        }

        results.push(rep);
      }
      return results;
    }

    return [this.buildUnreachableReport(ep.name, ep, nowIso)];
  }

  private async fetchDockerEngineDf(
    hostName: string,
    ep: HostEndpointConfig,
    dfUrl: string,
    infoUrl: string,
    headers: Record<string, string>,
    bloatThresholdGb: number,
    nowIso: string
  ): Promise<HostStorageReport> {
    try {
      const dfRes = await requestUrl({
        url: dfUrl,
        method: "GET",
        headers,
      });
      const df = (dfRes.json ?? {}) as DockerDfPayload;

      let info: Record<string, unknown> = {};
      try {
        const infoRes = await requestUrl({
          url: infoUrl,
          method: "GET",
          headers,
        });
        info = (infoRes.json ?? {}) as Record<string, unknown>;
      } catch {
        // `/info` is optional if socket proxy only enables `/system/df`
      }

      const images: Array<Record<string, unknown>> = Array.isArray(df.Images)
        ? df.Images
        : [];
      const containers: Array<Record<string, unknown>> = Array.isArray(df.Containers)
        ? df.Containers
        : [];
      const volumes: Array<Record<string, unknown>> = Array.isArray(df.Volumes)
        ? df.Volumes
        : [];
      const buildCache: Array<Record<string, unknown>> = Array.isArray(df.BuildCache)
        ? df.BuildCache
        : [];

      // Images accounting
      let imagesTotalBytes = 0;
      let imagesReclaimableBytes = 0;
      let unusedImagesCount = 0;
      for (const img of images) {
        const size = Number(img.Size || 0);
        const shared = Number(img.SharedSize || 0);
        const refCount = Number(img.Containers ?? 0);
        const effectiveSize = Math.max(0, size - shared);
        imagesTotalBytes += effectiveSize;
        if (refCount <= 0) {
          unusedImagesCount++;
          imagesReclaimableBytes += effectiveSize;
        }
      }

      // Containers writable layer accounting
      let containersTotalBytes = 0;
      let containersReclaimableBytes = 0;
      for (const c of containers) {
        const rwSize = Number(c.SizeRw || 0);
        const state = String(c.State || "").toLowerCase();
        containersTotalBytes += rwSize;
        if (state === "exited" || state === "dead" || state === "created") {
          containersReclaimableBytes += rwSize;
        }
      }

      // Volumes accounting
      let volumesTotalBytes = 0;
      let volumesReclaimableBytes = 0;
      for (const v of volumes) {
        const usage = (v.UsageData as Record<string, unknown>) || {};
        const size = Number(usage.Size || 0);
        const refCount = Number(usage.RefCount ?? 1);
        if (size > 0) {
          volumesTotalBytes += size;
          if (refCount <= 0) {
            volumesReclaimableBytes += size;
          }
        }
      }

      // Build cache accounting
      let buildCacheTotalBytes = 0;
      let buildCacheReclaimableBytes = 0;
      for (const bc of buildCache) {
        const size = Number(bc.Size || 0);
        const inUse = Boolean(bc.InUse);
        buildCacheTotalBytes += size;
        if (!inUse) {
          buildCacheReclaimableBytes += size;
        }
      }

      const toMb = (bytes: number) => Math.round((bytes / (1024 * 1024)) * 10) / 10;
      const toGb = (bytes: number) =>
        Math.round((bytes / (1024 * 1024 * 1024)) * 100) / 100;

      const totalBytes =
        imagesTotalBytes +
        containersTotalBytes +
        volumesTotalBytes +
        buildCacheTotalBytes;
      const reclaimableBytes =
        imagesReclaimableBytes +
        containersReclaimableBytes +
        volumesReclaimableBytes +
        buildCacheReclaimableBytes;

      const totalDiskGb = toGb(totalBytes);
      const reclaimableGb = toGb(reclaimableBytes);

      let storageRag: RagStatus = "green";
      if (reclaimableGb >= bloatThresholdGb * 2) {
        storageRag = "red";
      } else if (reclaimableGb >= bloatThresholdGb) {
        storageRag = "amber";
      }

      const memBytes = Number(info.MemTotal || 0);
      const memoryGb =
        memBytes > 0 ? Math.round((memBytes / (1024 * 1024 * 1024)) * 10) / 10 : undefined;

      return {
        host: hostName,
        manager: ep.manager,
        managedBy: ep.name,
        reachable: true,
        dockerVersion: typeof info.ServerVersion === "string" ? info.ServerVersion : undefined,
        osName: typeof info.OperatingSystem === "string" ? info.OperatingSystem : undefined,
        cpuCount: typeof info.NCPU === "number" ? info.NCPU : undefined,
        memoryGb,
        imagesTotalMb: toMb(imagesTotalBytes),
        imagesReclaimableMb: toMb(imagesReclaimableBytes),
        imagesCount: images.length,
        unusedImagesCount,
        containersTotalMb: toMb(containersTotalBytes),
        containersReclaimableMb: toMb(containersReclaimableBytes),
        volumesTotalMb: toMb(volumesTotalBytes),
        volumesReclaimableMb: toMb(volumesReclaimableBytes),
        volumesCount: volumes.length,
        buildCacheTotalMb: toMb(buildCacheTotalBytes),
        buildCacheReclaimableMb: toMb(buildCacheReclaimableBytes),
        totalDiskGb,
        reclaimableGb,
        storageRag,
        lastAudited: nowIso,
      };
    } catch {
      return this.buildUnreachableReport(hostName, ep, nowIso);
    }
  }

  private buildUnreachableReport(
    hostName: string,
    ep: HostEndpointConfig,
    nowIso: string
  ): HostStorageReport {
    return {
      host: hostName,
      manager: ep.manager,
      managedBy: ep.name,
      reachable: false,
      imagesTotalMb: 0,
      imagesReclaimableMb: 0,
      imagesCount: 0,
      unusedImagesCount: 0,
      containersTotalMb: 0,
      containersReclaimableMb: 0,
      volumesTotalMb: 0,
      volumesReclaimableMb: 0,
      volumesCount: 0,
      buildCacheTotalMb: 0,
      buildCacheReclaimableMb: 0,
      totalDiskGb: 0,
      reclaimableGb: 0,
      storageRag: "amber",
      lastAudited: nowIso,
    };
  }

  private renderHostStorageNote(
    rep: HostStorageReport,
    thresholdGb: number
  ): string {
    const lines: string[] = [
      "---",
      "type: docker-host-storage",
      `host: "${rep.host}"`,
      `manager: ${rep.manager}`,
      `managed_by: "${rep.managedBy}"`,
      `reachable: ${rep.reachable}`,
      `storage_rag: ${rep.storageRag}`,
      `total_disk_gb: ${rep.totalDiskGb}`,
      `reclaimable_gb: ${rep.reclaimableGb}`,
      `images_total_mb: ${rep.imagesTotalMb}`,
      `images_reclaimable_mb: ${rep.imagesReclaimableMb}`,
      `unused_images_count: ${rep.unusedImagesCount}`,
      `volumes_total_mb: ${rep.volumesTotalMb}`,
      `volumes_reclaimable_mb: ${rep.volumesReclaimableMb}`,
      `build_cache_total_mb: ${rep.buildCacheTotalMb}`,
      `build_cache_reclaimable_mb: ${rep.buildCacheReclaimableMb}`,
      ...(rep.dockerVersion ? [`docker_version: "${rep.dockerVersion}"`] : []),
      ...(rep.cpuCount ? [`cpu_count: ${rep.cpuCount}`] : []),
      ...(rep.memoryGb ? [`memory_gb: ${rep.memoryGb}`] : []),
      `last_audited: "${rep.lastAudited}"`,
      "---",
      "",
      `# ${rep.host} — Docker Storage & Resource Telemetry`,
      "",
    ];

    if (!rep.reachable) {
      lines.push(
        "> [!warning] `/system/df` Telemetry Unavailable",
        "> Enable `SYSTEM=1` (or `IMAGES=1`, `VOLUMES=1`, `INFO=1`) on your `docker-socket-proxy` or verify endpoint reachability to collect disk bloat metrics.",
        ""
      );
      return lines.join("\n");
    }

    if (rep.reclaimableGb >= thresholdGb) {
      lines.push(
        `> [!warning] Reclaimable Disk Bloat Alert (${rep.reclaimableGb.toFixed(2)} GB >= ${thresholdGb} GB threshold)`,
        "> Run the cleanup commands below via SSH on this host to reclaim unused image layers and build cache:",
        "> ```bash",
        "> docker image prune -af",
        "> docker builder prune -af",
        "> ```",
        ""
      );
    }

    lines.push(
      "| Category | Total Size | Reclaimable | Count |",
      "| :--- | ---: | ---: | ---: |",
      `| **Images** | ${(rep.imagesTotalMb / 1024).toFixed(2)} GB | ${(rep.imagesReclaimableMb / 1024).toFixed(2)} GB | ${rep.imagesCount} (${rep.unusedImagesCount} unused) |`,
      `| **Containers (RW)** | ${(rep.containersTotalMb / 1024).toFixed(2)} GB | ${(rep.containersReclaimableMb / 1024).toFixed(2)} GB | — |`,
      `| **Local Volumes** | ${(rep.volumesTotalMb / 1024).toFixed(2)} GB | ${(rep.volumesReclaimableMb / 1024).toFixed(2)} GB | ${rep.volumesCount} |`,
      `| **Build Cache** | ${(rep.buildCacheTotalMb / 1024).toFixed(2)} GB | ${(rep.buildCacheReclaimableMb / 1024).toFixed(2)} GB | — |`,
      `| **Total Fleet Footprint** | **${rep.totalDiskGb.toFixed(2)} GB** | **${rep.reclaimableGb.toFixed(2)} GB** | — |`,
      ""
    );

    return lines.join("\n");
  }

  private renderHostStorageBase(serversFolder: string): string {
    return [
      "filters:",
      "  and:",
      `    - file.inFolder("${serversFolder}")`,
      '    - type == "docker-host-storage"',
      "views:",
      "  - type: table",
      "    name: Host Disk Bloat & Resource Telemetry",
      "    order:",
      "      - host",
      "      - storage_rag",
      "      - total_disk_gb",
      "      - reclaimable_gb",
      "      - unused_images_count",
      "      - images_reclaimable_mb",
      "      - build_cache_reclaimable_mb",
      "      - volumes_total_mb",
      "      - cpu_count",
      "      - memory_gb",
      "      - docker_version",
      "    sort:",
      "      - property: reclaimable_gb",
      "        direction: DESC",
      "",
    ].join("\n");
  }

  private renderSummaryMarkdown(
    reports: HostStorageReport[],
    thresholdGb: number
  ): string {
    const totalFootprint = reports.reduce((acc, r) => acc + r.totalDiskGb, 0);
    const totalReclaimable = reports.reduce((acc, r) => acc + r.reclaimableGb, 0);

    const lines: string[] = [
      "---",
      "type: docker-storage-summary",
      `last_audited: "${new Date().toISOString()}"`,
      `fleet_total_gb: ${Math.round(totalFootprint * 100) / 100}`,
      `fleet_reclaimable_gb: ${Math.round(totalReclaimable * 100) / 100}`,
      "---",
      "",
      "# Fleet Storage & Reclaimable Disk Bloat Audit",
      "",
      `> Interactive Bases table: [[Host-Storage.base]] | Bloat threshold: **${thresholdGb} GB**`,
      "",
      `- **Total Fleet Docker Storage:** ${totalFootprint.toFixed(2)} GB`,
      `- **Total Reclaimable Space:** ${totalReclaimable.toFixed(2)} GB`,
      "",
      "| Host | Status | Total Used | Reclaimable | Unused Images | Build Cache | Specs |",
      "| :--- | :--- | ---: | ---: | ---: | ---: | :--- |",
    ];

    for (const r of reports) {
      if (!r.reachable) {
        lines.push(
          `| **${r.host}** | ⚠️ Unreachable | — | — | — | — | — |`
        );
        continue;
      }
      const badge =
        r.storageRag === "red"
          ? "🔴 RED"
          : r.storageRag === "amber"
          ? "🟠 AMBER"
          : "🟢 GREEN";
      const specs =
        r.cpuCount && r.memoryGb
          ? `${r.cpuCount} vCPU / ${r.memoryGb} GB RAM`
          : r.dockerVersion || "—";

      lines.push(
        `| [[${r.host}/_Host-Storage\\|${r.host}]] | ${badge} | ${r.totalDiskGb.toFixed(2)} GB | **${r.reclaimableGb.toFixed(2)} GB** | ${r.unusedImagesCount} (${(r.imagesReclaimableMb / 1024).toFixed(2)} GB) | ${(r.buildCacheTotalMb / 1024).toFixed(2)} GB | ${specs} |`
      );
    }

    lines.push("");
    return lines.join("\n");
  }

  private buildAuthHeaders(ep: HostEndpointConfig): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (ep.apiKey) {
      if (ep.manager === "portainer") {
        headers["X-API-Key"] = ep.apiKey;
      } else {
        headers["Authorization"] = `Bearer ${ep.apiKey}`;
      }
    }
    if (ep.sessionCookie) {
      headers["Cookie"] = ep.sessionCookie;
    }
    return headers;
  }

  private sanitizePathSegment(segment: string): string {
    return segment.replace(/[<>:"/\\|?*]+/g, "-").trim() || "unnamed";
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