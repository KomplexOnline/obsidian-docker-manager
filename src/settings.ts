import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import { POLAR_CHECKOUT_URL } from "./licensing/licenseManager";
import DockerFleetPlugin from "./main";
import {
  DiscoveredEnvironment,
  FREE_TIER_MAX_HOSTS,
  HostEndpointConfig,
  ManagerType,
  TransportType,
  parseEnvironmentHostMap,
  serializeEnvironmentHostMap,
  suggestCleanHostSlug,
} from "./types";

export class DockerFleetSettingTab extends PluginSettingTab {
  plugin: DockerFleetPlugin;

  constructor(app: App, plugin: DockerFleetPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", {
      text: "Docker Fleet & Config Manager Settings",
    });

    const isPro = this.plugin.licenseManager.isProActive();

    // --- Pro License & Polar.sh Activation Card ---
    const licenseBox = containerEl.createDiv({
      cls: "docker-fleet-license-box",
    });
    licenseBox.style.padding = "12px 14px";
    licenseBox.style.marginBottom = "18px";
    licenseBox.style.borderRadius = "8px";
    licenseBox.style.border = isPro
      ? "1px solid var(--color-green)"
      : "1px solid var(--background-modifier-border)";
    licenseBox.style.background = "var(--background-secondary)";

    new Setting(licenseBox)
      .setName(
        isPro
          ? "Docker Fleet Pro — Active"
          : `Docker Fleet Pro — Free Tier (Up to ${FREE_TIER_MAX_HOSTS} Hosts)`
      )
      .setDesc(
        isPro
          ? `Unlocked for unlimited hosts, Topology Canvas, Storage Bloat & Drift Audits.${
              this.plugin.settings.proLastValidatedAt
                ? ` Last verified: ${new Date(
                    this.plugin.settings.proLastValidatedAt
                  ).toLocaleDateString()}.`
                : ""
            }`
          : "Upgrade via Polar.sh to unlock unlimited Docker hosts, interactive Network & Service Topology Canvas, /system/df Storage Bloat Audits, and Duplicate/Drift detection."
      )
      .addButton((btn) => {
        if (!isPro) {
          btn
            .setButtonText("Get Pro License")
            .setCta()
            .onClick(() => {
              window.open(POLAR_CHECKOUT_URL, "_blank");
            });
        } else {
          btn.setButtonText("Re-verify").onClick(async () => {
            const res = await this.plugin.licenseManager.validateLicense();
            new Notice(res.message);
            this.display();
          });
        }
      });

    let pendingKey = this.plugin.settings.proLicenseKey || "";

    new Setting(licenseBox)
      .setName("Polar.sh License Key")
      .setDesc(
        "Paste your DFPRO license key from your Polar.sh receipt or customer portal."
      )
      .addText((text) => {
        text
          .setPlaceholder("DFPRO-XXXX-XXXX-XXXX")
          .setValue(pendingKey)
          .onChange((val) => {
            pendingKey = val.trim();
          });
      })
      .addButton((btn) => {
        btn
          .setButtonText(isPro ? "Update Key" : "Activate")
          .setCta()
          .onClick(async () => {
            btn.setDisabled(true);
            btn.setButtonText("Checking...");
            const res = await this.plugin.licenseManager.activateLicense(
              pendingKey
            );
            new Notice(res.message);
            this.display();
          });
      })
      .addExtraButton((btn) => {
        if (isPro) {
          btn
            .setIcon("x-circle")
            .setTooltip("Deactivate license on this device")
            .onClick(async () => {
              const res = await this.plugin.licenseManager.deactivateLicense();
              new Notice(res.message);
              this.display();
            });
        }
      });

    // --- General Vault & Sync Settings ---
    new Setting(containerEl)
      .setName("Target Vault Folder")
      .setDesc(
        "Root folder where Docker dashboards, server stack notes, and history snapshots will be stored."
      )
      .addText((text) =>
        text
          .setPlaceholder("Docker")
          .setValue(this.plugin.settings.targetFolder)
          .onChange(async (value) => {
            this.plugin.settings.targetFolder = value.trim() || "Docker";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Background Sync Interval (minutes)")
      .setDesc(
        "How often to poll active Docker hosts in the background. Set to 0 to disable automatic polling."
      )
      .addText((text) =>
        text
          .setPlaceholder("15")
          .setValue(String(this.plugin.settings.pollIntervalMinutes))
          .onChange(async (value) => {
            const parsed = parseInt(value, 10);
            this.plugin.settings.pollIntervalMinutes =
              !isNaN(parsed) && parsed >= 0 ? parsed : 15;
            await this.plugin.saveSettings();
            this.plugin.restartPollingTimer();
          })
      );

    new Setting(containerEl)
      .setName("Host Storage Bloat Alert Threshold (GB)")
      .setDesc(
        "Reclaimable image/build-cache size (in GB) that triggers an Amber/Red warning during Pro Host Storage Audits."
      )
      .addText((text) =>
        text
          .setPlaceholder("5")
          .setValue(String(this.plugin.settings.storageBloatThresholdGb ?? 5))
          .onChange(async (value) => {
            const parsed = parseFloat(value);
            this.plugin.settings.storageBloatThresholdGb =
              !isNaN(parsed) && parsed > 0 ? parsed : 5;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Custom Secret Key Patterns")
      .setDesc(
        "Comma-separated environment variable substrings to mask as *** in addition to PASSWORD, SECRET, TOKEN, KEY, PASS."
      )
      .addText((text) =>
        text
          .setPlaceholder("WEBHOOK, PRIVATE, CERT, CREDENTIAL")
          .setValue(this.plugin.settings.customSecretPatterns.join(", "))
          .onChange(async (value) => {
            this.plugin.settings.customSecretPatterns = value
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Manual Fleet Sync & Dashboards")
      .setDesc(
        "Immediately pull read-only configurations from all enabled Docker hosts."
      )
      .addButton((btn) =>
        btn
          .setButtonText("Sync All Hosts Now")
          .setCta()
          .onClick(async () => {
            await this.plugin.syncAllEndpoints(true);
          })
      );

    // --- Configured Docker Endpoints ---
    containerEl.createEl("h3", { text: "Docker Hosts & Control Planes" });

    if (!isPro) {
      const capNotice = containerEl.createDiv();
      capNotice.style.marginBottom = "12px";
      capNotice.style.fontSize = "0.9em";
      capNotice.style.color = "var(--text-muted)";
      capNotice.setText(
        `Free Tier syncs up to ${FREE_TIER_MAX_HOSTS} enabled hosts. Upgrade to Pro for unlimited hosts.`
      );
    }

    new Setting(containerEl)
      .setName("Add Docker Endpoint")
      .setDesc(
        "Configure a Dockhand instance, Portainer instance, or direct Docker Engine / Socket Proxy."
      )
      .addButton((btn) =>
        btn
          .setButtonText("+ Add Host")
          .setCta()
          .onClick(async () => {
            const newEndpoint: HostEndpointConfig = {
              id: `host-${Date.now()}`,
              name: `Host-${this.plugin.settings.endpoints.length + 1}`,
              manager: "dockhand",
              transport: "http",
              url: "http://192.168.1.100:3000",
              apiKey: "",
              environmentHostMap: "",
              discoveredEnvironments: [],
              wudEnabled: false,
              wudUrl: "",
              wudToken: "",
              enabled: true,
            };
            this.plugin.settings.endpoints.push(newEndpoint);
            await this.plugin.saveSettings();
            this.display();
          })
      );

    this.plugin.settings.endpoints.forEach((ep, index) => {
      this.renderEndpointCard(containerEl, ep, index);
    });
  }

  private renderEndpointCard(
    containerEl: HTMLElement,
    endpoint: HostEndpointConfig,
    index: number
  ): void {
    if (!endpoint.environmentHostMap && endpoint.dockhandEnvIds) {
      endpoint.environmentHostMap = endpoint.dockhandEnvIds;
    }

    const card = containerEl.createDiv({
      cls: "docker-fleet-endpoint-card",
    });
    card.style.border = "1px solid var(--background-modifier-border)";
    card.style.borderRadius = "8px";
    card.style.padding = "12px 16px";
    card.style.marginBottom = "16px";

    new Setting(card)
      .setName(`Host #${index + 1}: ${endpoint.name || "Unnamed"}`)
      .setDesc("Enable or disable polling for this endpoint.")
      .addToggle((toggle) =>
        toggle.setValue(endpoint.enabled).onChange(async (val) => {
          endpoint.enabled = val;
          await this.plugin.saveSettings();
        })
      )
      .addButton((btn) =>
        btn.setButtonText("Test Connection").onClick(async () => {
          btn.setButtonText("Testing...");
          btn.setDisabled(true);
          const ok = await this.plugin.testEndpointConnection(endpoint);
          btn.setDisabled(false);
          btn.setButtonText("Test Connection");
          if (ok) {
            new Notice(`Connected to ${endpoint.name} (${endpoint.manager})!`);
          } else {
            new Notice(
              `Connection failed for ${endpoint.name}. Check URL, transport, and credentials.`
            );
          }
        })
      )
      .addExtraButton((btn) =>
        btn
          .setIcon("trash")
          .setTooltip("Delete host")
          .onClick(async () => {
            this.plugin.settings.endpoints.splice(index, 1);
            await this.plugin.saveSettings();
            this.display();
          })
      );

    new Setting(card)
      .setName("Default Host Name (Folder Slug)")
      .setDesc(
        "Primary server name (e.g., Olympus, Asgard, Cyborg, Alienware)."
      )
      .addText((text) =>
        text
          .setPlaceholder("Olympus")
          .setValue(endpoint.name)
          .onChange(async (val) => {
            endpoint.name = val.trim() || "Unnamed";
            await this.plugin.saveSettings();
          })
      );

    new Setting(card)
      .setName("Control Plane / Manager")
      .addDropdown((drop) =>
        drop
          .addOption("dockhand", "Dockhand (Primary)")
          .addOption("portainer", "Portainer (Secondary)")
          .addOption("standalone", "Standalone Docker Engine / Socket Proxy")
          .setValue(endpoint.manager)
          .onChange(async (val) => {
            endpoint.manager = val as ManagerType;
            if (endpoint.manager !== "standalone") {
              endpoint.transport = "http";
            }
            await this.plugin.saveSettings();
            this.display();
          })
      );

    if (endpoint.manager === "standalone") {
      new Setting(card)
        .setName("Engine Transport")
        .addDropdown((drop) =>
          drop
            .addOption("http", "HTTP / HTTPS (docker-socket-proxy)")
            .addOption("unix-socket", "Local Unix Socket (/var/run/docker.sock)")
            .addOption("windows-pipe", "Windows Named Pipe (//./pipe/docker_engine)")
            .setValue(endpoint.transport)
            .onChange(async (val) => {
              endpoint.transport = val as TransportType;
              if (val === "unix-socket") {
                endpoint.url = "/var/run/docker.sock";
              } else if (val === "windows-pipe") {
                endpoint.url = "//./pipe/docker_engine";
              }
              await this.plugin.saveSettings();
              this.display();
            })
        );
    }

    new Setting(card)
      .setName("Endpoint URL or Socket Path")
      .addText((text) =>
        text
          .setPlaceholder("http://192.168.1.100:3000")
          .setValue(endpoint.url)
          .onChange(async (val) => {
            endpoint.url = val.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(card)
      .setName("API Key / Bearer Token (optional)")
      .setDesc(
        "Portainer X-API-Key (ptr_...) or Dockhand Bearer / API key."
      )
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("ptr_... or Bearer token")
          .setValue(endpoint.apiKey || "")
          .onChange(async (val) => {
            endpoint.apiKey = val.trim();
            await this.plugin.saveSettings();
          });
      });

    if (endpoint.manager === "dockhand" || endpoint.manager === "portainer") {
      new Setting(card)
        .setName("Session Cookie (optional fallback)")
        .setDesc(
          "Required for Dockhand versions without API keys (e.g., dockhand.sid=...)."
        )
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("dockhand.sid=...")
            .setValue(endpoint.sessionCookie || "")
            .onChange(async (val) => {
              endpoint.sessionCookie = val.trim();
              await this.plugin.saveSettings();
            });
        });

      this.renderEnvironmentRoutingSection(card, endpoint);
    }

    this.renderWudOptionalSection(card, endpoint);
  }

  private renderEnvironmentRoutingSection(
    card: HTMLElement,
    endpoint: HostEndpointConfig
  ): void {
    const envBox = card.createDiv();
    envBox.style.marginTop = "10px";
    envBox.style.padding = "10px 12px";
    envBox.style.borderRadius = "6px";
    envBox.style.background = "var(--background-secondary)";

    new Setting(envBox)
      .setName("Multi-Environment → Host Routing Map")
      .setDesc(
        "Map environment IDs to target host folders (e.g., 1=Olympus, 2=Cyborg) or click Discover Environments."
      )
      .addButton((btn) =>
        btn.setButtonText("Discover Environments").onClick(async () => {
          btn.setDisabled(true);
          btn.setButtonText("Discovering...");
          try {
            const discovered = await this.discoverEnvironmentsForEndpoint(
              endpoint
            );
            const existingMap = parseEnvironmentHostMap(
              endpoint.environmentHostMap,
              endpoint.name
            );
            endpoint.discoveredEnvironments = discovered.map((d) => ({
              ...d,
              enabled: existingMap.size === 0 ? true : existingMap.has(d.id),
              suggestedHost:
                existingMap.get(d.id) ||
                suggestCleanHostSlug(d.name, d.id, endpoint.name),
            }));
            endpoint.environmentHostMap = serializeEnvironmentHostMap(
              endpoint.discoveredEnvironments
            );
            await this.plugin.saveSettings();
            new Notice(
              `Discovered ${discovered.length} environment(s) on ${endpoint.name}.`
            );
            this.display();
          } catch (err) {
            new Notice(
              `Environment discovery failed: ${err instanceof Error ? err.message : "check credentials"}`
            );
          } finally {
            btn.setDisabled(false);
            btn.setButtonText("Discover Environments");
          }
        })
      );

    new Setting(envBox)
      .setName("Environment Host Map")
      .addText((text) =>
        text
          .setPlaceholder("1=Olympus, 2=Cyborg")
          .setValue(endpoint.environmentHostMap || "")
          .onChange(async (val) => {
            endpoint.environmentHostMap = val.trim();
            await this.plugin.saveSettings();
          })
      );

    if (
      endpoint.discoveredEnvironments &&
      endpoint.discoveredEnvironments.length > 0
    ) {
      for (const envItem of endpoint.discoveredEnvironments) {
        new Setting(envBox)
          .setName(`Env #${envItem.id}: ${envItem.name}`)
          .addToggle((t) =>
            t.setValue(envItem.enabled).onChange(async (val) => {
              envItem.enabled = val;
              endpoint.environmentHostMap = serializeEnvironmentHostMap(
                endpoint.discoveredEnvironments || []
              );
              await this.plugin.saveSettings();
            })
          )
          .addText((txt) =>
            txt
              .setPlaceholder("Target Host Folder")
              .setValue(envItem.suggestedHost)
              .onChange(async (val) => {
                envItem.suggestedHost = val.trim();
                endpoint.environmentHostMap = serializeEnvironmentHostMap(
                  endpoint.discoveredEnvironments || []
                );
                await this.plugin.saveSettings();
              })
          );
      }
    }
  }

  private async discoverEnvironmentsForEndpoint(
    endpoint: HostEndpointConfig
  ): Promise<DiscoveredEnvironment[]> {
    const { DockhandCollector } = await import("./collectors/dockhand");
    const { PortainerCollector } = await import("./collectors/portainer");
    const { YamlSanitizer } = await import("./sanitizer");

    const sanitizer = new YamlSanitizer(
      this.plugin.settings.customSecretPatterns
    );
    if (endpoint.manager === "dockhand") {
      const collector = new DockhandCollector(sanitizer);
      return collector.discoverEnvironments
        ? collector.discoverEnvironments(endpoint)
        : [];
    }
    if (endpoint.manager === "portainer") {
      const collector = new PortainerCollector(sanitizer);
      return collector.discoverEnvironments
        ? collector.discoverEnvironments(endpoint)
        : [];
    }
    return [];
  }

  private renderWudOptionalSection(
    card: HTMLElement,
    endpoint: HostEndpointConfig
  ): void {
    const wudBox = card.createDiv();
    wudBox.style.marginTop = "10px";
    wudBox.style.padding = "10px 12px";
    wudBox.style.borderRadius = "6px";
    wudBox.style.background = "var(--background-secondary)";

    new Setting(wudBox)
      .setName("Enable What's Up Docker (WUD) Enrichment")
      .setDesc(
        "Optional: Poll a WUD instance for SemVer container update badges (major = Red, minor/patch = Amber)."
      )
      .addToggle((toggle) =>
        toggle.setValue(Boolean(endpoint.wudEnabled)).onChange(async (val) => {
          endpoint.wudEnabled = val;
          await this.plugin.saveSettings();
          this.display();
        })
      );

    if (endpoint.wudEnabled) {
      new Setting(wudBox)
        .setName("WUD Base URL")
        .addText((text) =>
          text
            .setPlaceholder("http://192.168.1.100:3001")
            .setValue(endpoint.wudUrl || "")
            .onChange(async (val) => {
              endpoint.wudUrl = val.trim();
              await this.plugin.saveSettings();
            })
        );

      new Setting(wudBox)
        .setName("WUD Credentials / Auth Token (optional)")
        .setDesc(
          "Leave blank if WUD has no auth on your LAN, or enter username:password (e.g., admin:YourPassword) or a Bearer token."
        )
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("admin:YourPassword")
            .setValue(endpoint.wudToken || "")
            .onChange(async (val) => {
              endpoint.wudToken = val.trim();
              await this.plugin.saveSettings();
            });
        });
    }
  }
}