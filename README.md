\# Docker Fleet \& Config Manager for Obsidian



A local-first, strictly \*\*read-only\*\* Docker observability and configuration manager for Obsidian. Sync Docker Compose files, container health, port/volume mappings, and Red/Amber/Green (RAG) status alerts from \*\*Dockhand\*\*, \*\*Portainer\*\*, and \*\*Docker Engine\*\* directly into Markdown notes and \*\*Obsidian Bases\*\* dashboards.



\## Key Features



\### Free Tier (Up to 2 Docker Hosts)

\- \*\*Read-Only Multi-Manager Sync:\*\* Polls Dockhand, Portainer, and standalone Docker Engines (`docker-socket-proxy`, Unix socket, or Windows Named Pipe) using non-destructive `GET` requests only.

\- \*\*Automatic Secret Redaction:\*\* Masks sensitive environment variables (`PASSWORD`, `SECRET`, `TOKEN`, `KEY`, `PASS`, plus custom patterns) as `\*\*\*` before writing to disk.

\- \*\*Locked YAML Viewer (`docker-yaml-readonly`):\*\* Renders sanitized Compose YAML inside a read-only block with one-click copy while preserving manual notes below `<!-- AUTO-GENERATED -->`.

\- \*\*SHA-256 Change Detection \& Version History:\*\* Skips unnecessary disk writes when configurations are unchanged and stores timestamped YAML snapshots with a side-by-side red/green diff modal.

\- \*\*Optional What's Up Docker (WUD) \& CVE Enrichment:\*\* Classifies pending SemVer updates (`major` = Red, `minor`/`patch` = Amber) and vulnerability counts.

\- \*\*Pre-Built Obsidian Bases Dashboards:\*\* Auto-generates `Fleet-Table.base`, `Host-Cards.base`, `Port-and-Mount-Matrix.base`, `RAG-Triage-Board.base`, and `Fleet-Capacity.base`.



\### Pro Tier (One-Time License via Polar.sh)

\- \*\*Unlimited Docker Hosts \& Hub-and-Spoke Environment Routing\*\*

\- \*\*Interactive Fleet Network \& Service Topology (`.canvas` + Mermaid)\*\*

\- \*\*Host Storage \& Reclaimable Disk Bloat Auditor (`/system/df`)\*\*

\- \*\*Duplicate Stack, Config Drift \& Orphan Container Auditor\*\*

\- \*\*Interactive Pro Filter Toolbar \& Per-Server Port Summary Cards\*\*



> \*\*Paid Features \& Network Disclosure:\*\* Core functionality for up to 2 hosts is free. Unlocking Pro features requires a one-time license key from \[Polar.sh](https://buy.polar.sh/polar\_cl\_BF8GRrRhYaIo99yCW0S7MXUWimxTtnQpBCMcu3SBy6i). When activating or periodically verifying a Pro key, the plugin connects to `https://api.polar.sh/v1/customer-portal/license-keys` (with a 14-day offline grace period for air-gapped or local-only networks). All Docker telemetry stays 100% local between Obsidian and your configured Docker hosts.



\## Setup \& Installation



1\. Install \*\*Docker Fleet \& Config Manager\*\* from Obsidian Community Plugins (or place `main.js`, `manifest.json`, and `styles.css` in `.obsidian/plugins/obsidian-docker-manager/`).

2\. Open \*\*Settings → Docker Fleet \& Config Manager\*\* and add your Dockhand, Portainer, or `docker-socket-proxy` endpoints.

3\. Click \*\*Sync All Hosts Now\*\* (or the container ribbon icon) to populate `Docker/Servers/` and `Docker/Dashboards/`.



\## License



MIT © \[Komplex Online LLC](https://github.com/KomplexOnline)

