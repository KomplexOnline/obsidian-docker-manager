import { App, Platform, requestUrl } from "obsidian";
import { PluginSettings } from "../types";

export const POLAR_ORGANIZATION_ID = "f7980c66-e6ce-41a6-9ce6-0be0889054a6";
export const POLAR_PRO_BENEFIT_ID = "1253c240-38a4-45ec-9a35-02d9bac4196a";
export const POLAR_CHECKOUT_URL =
  "https://buy.polar.sh/polar_cl_BF8GRrRhYaIo99yCW0S7MXUWimxTtnQpBCMcu3SBy6i";

const POLAR_API_BASE = "https://api.polar.sh/v1/customer-portal/license-keys";
const OFFLINE_GRACE_MS = 14 * 24 * 60 * 60 * 1000; // 14-day offline grace period

export interface LicenseCheckResult {
  valid: boolean;
  message: string;
  offlineGraceUsed?: boolean;
}

interface PolarCustomerInfo {
  email?: string;
}

interface PolarLicenseKeyPayload {
  id?: string;
  benefit_id?: string;
  status?: string;
  expires_at?: string | null;
  customer?: PolarCustomerInfo;
  license_key?: PolarLicenseKeyPayload;
  detail?: unknown;
  error?: unknown;
}

export class PolarLicenseManager {
  constructor(
    private app: App,
    private getSettings: () => PluginSettings,
    private saveSettings: () => Promise<void>
  ) {}

  /**
   * Synchronous entitlement check used by UI stylers, commands, and sync gates.
   * Honors cached validation + 14-day offline grace window.
   */
  public isProActive(): boolean {
    const s = this.getSettings();
    if (!s.proLicenseActivated) {
      return false;
    }

    if (s.proLicenseExpiresAt) {
      const expiryMs = Date.parse(s.proLicenseExpiresAt);
      if (!Number.isNaN(expiryMs) && Date.now() > expiryMs) {
        return false;
      }
    }

    if (s.proLicenseKey && s.proLastValidatedAt) {
      const lastValidatedMs = Date.parse(s.proLastValidatedAt);
      if (
        !Number.isNaN(lastValidatedMs) &&
        Date.now() - lastValidatedMs > OFFLINE_GRACE_MS
      ) {
        return false;
      }
    }

    return true;
  }

  /**
   * Activates a Polar license key on this vault/machine, falling back cleanly
   * to `/validate` if activation limits are disabled on the benefit.
   */
  public async activateLicense(rawKey: string): Promise<LicenseCheckResult> {
    const key = rawKey.trim();
    if (!key) {
      return { valid: false, message: "Please enter a Polar license key." };
    }

    const deviceLabel = this.buildDeviceLabel();

    try {
      const activateRes = await requestUrl({
        url: `${POLAR_API_BASE}/activate`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          key,
          organization_id: POLAR_ORGANIZATION_ID,
          label: deviceLabel,
          meta: {
            vault: this.app.vault.getName(),
            platform: Platform.isMacOS
              ? "macos"
              : Platform.isWin
              ? "windows"
              : "linux",
          },
        }),
        throw: false,
      });

      if (activateRes.status === 403) {
        return this.validateLicense(key, true);
      }

      const data = (activateRes.json ?? {}) as PolarLicenseKeyPayload;

      if (activateRes.status >= 200 && activateRes.status < 300) {
        const licenseObj: PolarLicenseKeyPayload = data.license_key ?? data;

        if (
          POLAR_PRO_BENEFIT_ID &&
          licenseObj.benefit_id &&
          licenseObj.benefit_id !== POLAR_PRO_BENEFIT_ID
        ) {
          return {
            valid: false,
            message: "This license key belongs to a different product tier.",
          };
        }

        if (licenseObj.status && licenseObj.status !== "granted") {
          return {
            valid: false,
            message: `License status is "${licenseObj.status}".`,
          };
        }

        const settings = this.getSettings();
        settings.proLicenseKey = key;
        settings.proLicenseActivated = true;
        settings.proActivationId = String(data.id ?? "");
        settings.proLastValidatedAt = new Date().toISOString();
        settings.proLicenseExpiresAt = licenseObj.expires_at ?? null;
        settings.proCustomerEmail = String(
          licenseObj.customer?.email ?? settings.proCustomerEmail ?? ""
        );
        await this.saveSettings();

        return {
          valid: true,
          message: "Pro license activated! All Pro fleet features are unlocked.",
        };
      }

      const rawDetail = data.detail ?? data.error;
      const errDetail =
        typeof rawDetail === "string"
          ? rawDetail
          : rawDetail !== undefined
          ? JSON.stringify(rawDetail)
          : `HTTP ${activateRes.status}`;
      return {
        valid: false,
        message: `Activation failed: ${errDetail}`,
      };
    } catch (err) {
      return {
        valid: false,
        message: `Could not reach Polar.sh (${err instanceof Error ? err.message : "network error"}).`,
      };
    }
  }

  /**
   * Re-validates the stored license key against Polar.sh.
   * On network failure, preserves Pro access if within the 14-day offline grace period.
   */
  public async validateLicense(
    overrideKey?: string,
    isInitialActivation = false
  ): Promise<LicenseCheckResult> {
    const settings = this.getSettings();
    const key = (overrideKey ?? settings.proLicenseKey ?? "").trim();

    if (!key) {
      settings.proLicenseActivated = false;
      await this.saveSettings();
      return { valid: false, message: "No license key configured." };
    }

    const payload: Record<string, unknown> = {
      key,
      organization_id: POLAR_ORGANIZATION_ID,
    };
    if (POLAR_PRO_BENEFIT_ID) {
      payload.benefit_id = POLAR_PRO_BENEFIT_ID;
    }
    if (settings.proActivationId) {
      payload.activation_id = settings.proActivationId;
    }

    try {
      const res = await requestUrl({
        url: `${POLAR_API_BASE}/validate`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(payload),
        throw: false,
      });

      if (res.status >= 200 && res.status < 300) {
        const data = (res.json ?? {}) as PolarLicenseKeyPayload;
        if (data.status !== "granted") {
          settings.proLicenseActivated = false;
          await this.saveSettings();
          return {
            valid: false,
            message: `License is no longer active (status: ${String(data.status ?? "unknown")}).`,
          };
        }

        settings.proLicenseKey = key;
        settings.proLicenseActivated = true;
        settings.proLastValidatedAt = new Date().toISOString();
        settings.proLicenseExpiresAt = data.expires_at ?? null;
        if (data.customer?.email) {
          settings.proCustomerEmail = String(data.customer.email);
        }
        await this.saveSettings();

        return {
          valid: true,
          message: isInitialActivation
            ? "Pro license activated! All Pro fleet features are unlocked."
            : "Pro license verified with Polar.sh.",
        };
      }

      if (res.status === 400 || res.status === 404 || res.status === 422) {
        settings.proLicenseActivated = false;
        settings.proActivationId = "";
        await this.saveSettings();
        return {
          valid: false,
          message: "License key is invalid, expired, or revoked.",
        };
      }

      return this.evaluateOfflineGraceFallback(
        `Polar returned HTTP ${res.status}`
      );
    } catch {
      return this.evaluateOfflineGraceFallback("Offline / Polar unreachable");
    }
  }

  /**
   * Deactivates the current machine seat in Polar and clears local Pro flags.
   */
  public async deactivateLicense(): Promise<LicenseCheckResult> {
    const settings = this.getSettings();
    const key = (settings.proLicenseKey || "").trim();
    const activationId = (settings.proActivationId || "").trim();

    if (key && activationId) {
      try {
        await requestUrl({
          url: `${POLAR_API_BASE}/deactivate`,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            key,
            organization_id: POLAR_ORGANIZATION_ID,
            activation_id: activationId,
          }),
          throw: false,
        });
      } catch {
        // Proceed with local deactivation even if offline
      }
    }

    settings.proLicenseKey = "";
    settings.proLicenseActivated = false;
    settings.proActivationId = "";
    settings.proLastValidatedAt = "";
    settings.proLicenseExpiresAt = null;
    settings.proCustomerEmail = "";
    await this.saveSettings();

    return {
      valid: false,
      message: "License deactivated on this device.",
    };
  }

  private evaluateOfflineGraceFallback(reason: string): LicenseCheckResult {
    const settings = this.getSettings();
    if (settings.proLicenseActivated && settings.proLastValidatedAt) {
      const lastMs = Date.parse(settings.proLastValidatedAt);
      if (!Number.isNaN(lastMs)) {
        const elapsed = Date.now() - lastMs;
        if (elapsed <= OFFLINE_GRACE_MS) {
          const daysLeft = Math.max(
            1,
            Math.ceil((OFFLINE_GRACE_MS - elapsed) / (24 * 60 * 60 * 1000))
          );
          return {
            valid: true,
            offlineGraceUsed: true,
            message: `${reason} — Pro active under 14-day offline grace (${daysLeft} day(s) remaining).`,
          };
        }
      }
    }

    return {
      valid: false,
      message: `${reason} — Offline grace period expired. Reconnect to re-validate.`,
    };
  }

  private buildDeviceLabel(): string {
    const vaultName = this.app.vault.getName() || "Obsidian Vault";
    const osLabel = Platform.isMacOS
      ? "macOS"
      : Platform.isWin
      ? "Windows"
      : "Linux";
    return `Obsidian (${vaultName} - ${osLabel})`.slice(0, 60);
  }
}