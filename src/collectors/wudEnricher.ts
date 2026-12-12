import { requestUrl, RequestUrlParam } from "obsidian";
import { HostEndpointConfig, NormalizedStack } from "../types";
import { computeRagStatus } from "./normalizer";

interface WudContainerRaw {
  id?: string;
  name?: string;
  watcher?: string;
  updateAvailable?: boolean;
  image?: {
    name?: string;
    tag?: {
      value?: string;
      semver?: boolean;
    };
  };
  result?: {
    tag?: string;
    digest?: string;
    created?: string;
  };
  updateKind?: {
    kind?: "tag" | "digest" | "unknown";
    semverDiff?: "major" | "minor" | "patch" | "prerelease" | "unknown";
  };
  labels?: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseWudContainerList(rawText: string): WudContainerRaw[] {
  const parsed: unknown = JSON.parse(rawText);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((item): item is WudContainerRaw => isRecord(item));
}

export class WudEnricher {
  /**
   * Tests reachability of a WUD instance (`GET /api/containers`).
   */
  public async testWudConnection(
    wudUrl: string,
    wudToken?: string
  ): Promise<boolean> {
    try {
      const containers = await this.fetchWudContainers(wudUrl, wudToken);
      return Array.isArray(containers);
    } catch (err) {
      console.error("[Odin Docker View] WUD connection test failed:", err);
      return false;
    }
  }

  public async enrichStacksForEndpoint(
    endpoint: HostEndpointConfig,
    stacks: NormalizedStack[]
  ): Promise<NormalizedStack[]> {
    if (!endpoint.wudEnabled || !endpoint.wudUrl?.trim() || stacks.length === 0) {
      return stacks;
    }

    let wudContainers: WudContainerRaw[] = [];
    try {
      wudContainers = await this.fetchWudContainers(
        endpoint.wudUrl,
        endpoint.wudToken
      );
    } catch (err) {
      console.warn(
        `[Odin Docker View] WUD enrichment skipped for "${endpoint.name}" (unreachable):`,
        err
      );
      return stacks;
    }

    if (wudContainers.length === 0) {
      return stacks;
    }

    return stacks.map((stack) => {
      const matchingWud = wudContainers.filter((wc) =>
        this.matchesStack(wc, stack)
      );

      if (matchingWud.length === 0) {
        return stack;
      }

      const outdatedItems = matchingWud.filter((wc) =>
        Boolean(wc.updateAvailable)
      );

      if (outdatedItems.length === 0) {
        return stack;
      }

      let hasMajorUpdate = false;
      const summaries: string[] = [];

      for (const item of outdatedItems) {
        const semverDiff = item.updateKind?.semverDiff;
        if (semverDiff === "major") {
          hasMajorUpdate = true;
        }

        const cName = (item.name || "container").replace(/^\//, "");
        const currentTag = item.image?.tag?.value || "current";
        const nextTag = item.result?.tag || "new digest";
        const diffLabel = semverDiff ? ` [${semverDiff}]` : "";
        summaries.push(`${cName}: ${currentTag} -> ${nextTag}${diffLabel}`);
      }

      const combinedPendingUpdates = Math.max(
        stack.pendingUpdates,
        outdatedItems.length
      );

      const enrichedRag = computeRagStatus(
        stack.status,
        stack.restartCount24h,
        combinedPendingUpdates,
        stack.cveCounts,
        hasMajorUpdate
      );

      return {
        ...stack,
        pendingUpdates: combinedPendingUpdates,
        ragStatus: enrichedRag,
        updateSummaries: summaries,
      };
    });
  }

  private matchesStack(wc: WudContainerRaw, stack: NormalizedStack): boolean {
    const targetStack = stack.stackName.trim().toLowerCase();

    const projectLabel =
      wc.labels?.["com.docker.compose.project"]?.trim().toLowerCase();
    if (projectLabel && projectLabel === targetStack) {
      return true;
    }

    const cleanName = (wc.name || "").replace(/^\//, "").trim().toLowerCase();
    if (!cleanName) return false;

    return (
      cleanName === targetStack ||
      cleanName.startsWith(`${targetStack}-`) ||
      cleanName.startsWith(`${targetStack}_`)
    );
  }

  private buildAuthHeader(token: string): string {
    const trimmed = token.trim();
    if (trimmed.startsWith("Basic ") || trimmed.startsWith("Bearer ")) {
      return trimmed;
    }
    if (trimmed.includes(":")) {
      const encoded = Buffer.from(trimmed, "utf8").toString("base64");
      return `Basic ${encoded}`;
    }
    return `Bearer ${trimmed}`;
  }

  private async fetchWudContainers(
    rawUrl: string,
    token?: string
  ): Promise<WudContainerRaw[]> {
    const baseUrl = rawUrl.trim().replace(/\/+$/, "");
    const headers: Record<string, string> = {
      Accept: "application/json",
    };

    if (token && token.trim()) {
      headers["Authorization"] = this.buildAuthHeader(token);
    }

    const req: RequestUrlParam = {
      url: `${baseUrl}/api/containers`,
      method: "GET",
      headers,
      throw: true,
    };

    const res = await requestUrl(req);
    return parseWudContainerList(res.text);
  }
}