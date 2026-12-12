import { CveCounts, RagStatus, StackStatus } from "../types";

export interface ContainerSummaryInput {
  name: string;
  image: string;
  state: string; // e.g., "running", "exited", "restarting", "paused"
  health?: string; // e.g., "healthy", "unhealthy", "starting"
  restartCount24h?: number;
  pendingUpdate?: boolean;
  updateKind?: "major" | "minor" | "patch" | "digest" | "none";
  cveCounts?: Partial<CveCounts>;
  ports?: string[];
  bindMounts?: string[];
  networks?: string[];
  hardwareDevices?: string[];
  labels?: Record<string, string>;
}

/**
 * Extracts a description from standard OCI or custom DockForge labels if present.
 */
export function extractDescriptionFromLabels(
  labels?: Record<string, string>
): string {
  if (!labels) return "";
  return (
    labels["com.dockforge.description"] ||
    labels["org.opencontainers.image.description"] ||
    labels["org.label-schema.description"] ||
    ""
  ).trim();
}

/**
 * Calculates aggregate stack running status from individual container states.
 */
export function computeStackStatus(containers: ContainerSummaryInput[]): StackStatus {
  if (containers.length === 0) return "exited";

  const runningCount = containers.filter(
    (c) => c.state.toLowerCase() === "running"
  ).length;
  const hasUnhealthyOrRestarting = containers.some(
    (c) =>
      c.state.toLowerCase() === "restarting" ||
      c.health?.toLowerCase() === "unhealthy"
  );

  if (runningCount === 0) return "exited";
  if (runningCount < containers.length) return "partial";
  if (hasUnhealthyOrRestarting) return "degraded";
  return "running";
}

/**
 * Computes hierarchical Red/Amber/Green (RAG) status based on health, CVEs, and updates.
 */
export function computeRagStatus(
  status: StackStatus,
  restartCount24h: number,
  pendingUpdates: number,
  cveCounts: CveCounts,
  hasMajorUpdate = false
): RagStatus {
  // RED: Exited/degraded stack, major update behind, High/Critical CVEs, or flapping restarts
  if (
    status === "exited" ||
    status === "degraded" ||
    status === "partial" ||
    hasMajorUpdate ||
    cveCounts.critical > 0 ||
    cveCounts.high > 0 ||
    restartCount24h >= 3
  ) {
    return "red";
  }

  // AMBER: Minor/patch updates pending, Low/Medium CVEs, or isolated restart in last 24h
  if (
    pendingUpdates > 0 ||
    cveCounts.medium > 0 ||
    cveCounts.low > 0 ||
    restartCount24h > 0
  ) {
    return "amber";
  }

  return "green";
}

/**
 * Safely normalizes, deduplicates, and sorts string arrays (even if an API slips in non-string values).
 */
export function uniqueSorted(items: unknown[]): string[] {
  return Array.from(
    new Set(
      items
        .filter((i): i is string => typeof i === "string")
        .map((i) => i.trim())
        .filter(Boolean)
    )
  ).sort();
}