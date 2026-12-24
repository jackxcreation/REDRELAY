# RedRelay Android Screen Specifications

Every screen adheres to: 1 clear primary purpose, minimal nested containment, honest state presentation, and adaptive tablet (`>= 600.dp`) / compact (`360.dp`) responsiveness.

---

## 1. Auth Flow (`Welcome`, `Login`, `Signup`, `ForgotPassword`)
- **WelcomeScreen**:
  - *Header*: Brand mark (`36dp`), "RedRelay" title, live Central Hub readiness indicator (`HUB LIVE` / `OFFLINE` / `SYNCING`).
  - *Primary Content*: Restraint-driven hero showcase (`Control Every Redis Node` + clean mesh summary), interactive Operating Mode selector (**Edge Node + Controller** vs **Controller Only**) with clear role tags, Hub URL/status strip.
  - *Primary CTA*: `Sign In` (`RRButtonPrimary`, Crimson). Secondary: `Create Account`, and in Edge mode `Use Local Node Offline`.
  - *Empty/Offline*: Hub offline state keeps local offline access enabled without faking Hub status.
- **LoginScreen**:
  - *Header*: Back button + compact brand mark + `Login | Create Account` segmented switcher.
  - *Content*: Username/Email input (`RRTextInput`), Password with visibility toggle, Terms & Privacy acceptance checkbox + inspectable policy sheet, Forgot Password trigger.
  - *States*: Inline field validation, spinner inside `Sign In` button, inline error banner on 401/network failure.
- **SignupScreen**:
  - *Content*: Username (debounced real `/api/auth/check-username` availability pill), Email, Password with 4-bar strength meter, Confirm Password, Terms checkbox.
- **ForgotPasswordScreen**:
  - *Content*: 2-step animated transition (`1. Request 6-digit OTP` -> `2. Enter OTP + New Password`).

---

## 2. Overview (`OverviewScreen` — Flagship Command Center)
- **Header (`RRTopAppBar`)**: RedRelay wordmark, `@username` workspace subtitle, `RRConnectionIndicator` (Hub state), Alert bell shortcut badge (count of open alerts), Profile avatar shortcut, Refresh button.
- **Elevated Health Bar (Single Hero Panel)**: Separates clearly into three labeled health columns:
  1. **Central Hub** (Live / Unreachable + API version)
  2. **Remote Fleet** (`online / total` nodes + selected active node link)
  3. **Local Phone** (`Running` / `Stopped` / `Controller-Only`, never mixed into remote node metrics!)
- **Active Node Strip**: Horizontal scrollable node switcher chips (shows remote nodes clearly tagged by platform + ON/OFF).
- **Compact Metric Grid**: 2-column (phone) / 3- or 6-column (tablet) compact tiles for the **selected node** (`Online Nodes`, `Ops/sec`, `Memory`, `Keys`, `EWMA RTT`, `Open Alerts`). Displays `"--"` / `"Unavailable"` when unmeasured — never `0` placeholder fakes.
- **Performance Visualization (`RRChartPanel`)**:
  - Range pills: `Live`, `1h`, `6h`, `24h`, `7d`. Ranges backed only by live session telemetry show explicit `"Session sample history only — run Performance Probe or wait for sampled ticks"` if `< 2` points, and server-historical windows only when `/api/nodes/:id/perf/overview` returns real history snapshots.
  - Touch scrub tooltip displaying exact timestamp/sample index + value.
- **Recent Activity (Flat Grouped Strip)**: Last 4 real audit/alert events with severity dot and timestamp.
- **Reachable Quick Action Dock**: Primary thumb actions for selected node: `Ping`, `Doctor` (expands inline checks), `Open Redis` (jumps to Redis Studio on this node), `Backup`, `Quick URI` (opens bottom sheet with copyable masked/generated URI & quick KV test).

---

## 3. Fleet (`FleetScreen` + `NodeDetailScreen`)
- **FleetScreen**:
  - *Header*: Title, node count badge, `+ Pair` quick action sheet, Refresh trigger.
  - *Controls*: `RRSearchField` + quick status/platform `RRFilterBar` + button to open `RRFilterSheet` (Full Sort/Filter bottom sheet) + compact `Batch` menu (`Ping All`, `Sync Telemetry`, `BGSAVE All`, `Compare 2 Nodes`).
  - *List*: Grouped hairline-divided `RRNodeListItem` rows showing Node Name, Platform pill (`Android`/`PC`/`Render`/`GitHub`), Online status dot + label, Redis memory, keys, ops/s, RTT, alert badge.
- **NodeDetailScreen**:
  - *Subnavigation (`RRSubNavigation`)*: `Overview` | `Metrics` | `Redis` | `Failover` | `Config & Security` | `Actions`.
  - Shows full remote node hardware telemetry, CPU/RAM/Battery/Temp, Redis keyspace summary, live node actions (`Sync`, `Restart Redis`, `Disconnect`, Power Override), Metadata/Group/Maintenance editor, **Failover Config + Mirror Snapshot + Live Switch Candidates + Failback**, plus destructive `Revoke & Unlink` behind `RRConfirmationDialog`.

---

## 4. Local Node (`LocalNodeScreen` — Edge Supervisor)
- **Hero Supervisor Panel**: Animated radial arc gauge (`LiveEngineArcGauge` — sweeps on true startup confirmation!), clear distinction between Service State, Redis Engine State (`Kotlin` vs `Native C`), Hub Uplink State (`WSS Connected` / `Reconnecting` / `Unlinked`), Link Status, Uptime, and Android 15/16 FGS timeout/boot notices if any.
- **Primary Control**: Prominent animated `Start 24x7` / `Stop Node` stateful button + `Restart` + `Pair / Re-Link` / `Unlink`. Does NOT turn green until foreground service reports `running == true`.
- **Battery, Network & Hardware Diagnostics (Flat Grouped Sections)**:
  - *Battery*: `%`, Charging/Plugged, Temp `°C`, Voltage `V`, Current `mA`, Health.
  - *Network & Traffic*: Transport (`Wi-Fi`/`5G NR`/`4G LTE`), Carrier, Signal `dBm`, Live Download/Upload speed vs App RX/TX today vs Total Device RX/TX today (strictly separated!).
  - *CPU, RAM & Storage*: CPU usage `%` + per-core freq expansion, System RAM, App/Redis Heap/Mem, `/data` Storage + Redis disk bytes, Unavailable metrics explicitly labeled `"Unavailable (kernel restricted)"`.
- **Engine & Power Configuration**: Valid options only (`Auto` vs `Pure Kotlin RESP2`, `auto`/`performance`/`charging_eco`/`thermal_throttle` with clear 1-line explanations of Hz and queue effects).
- **Local Logs Preview & Shortcut to Permission Center**.

---

## 5. Redis Studio (`RedisStudioScreen`)
- **Top Control Bar**: Target selector (`Remote: <node>` vs `Local Device`) + **DB 0–31 Dropdown/Selector** (`RRDropdown` or modal DB picker showing key counts per DB!) + `RRSubNavigation` (`Browser` | `CLI` | `Pipeline` | `Snippets` | `Insights`).
- **Browser**:
  - Pattern search + Type filter (`ALL`/`STRING`/`HASH`/`LIST`/`SET`/`ZSET`) + `+ Add` + `SCAN` pagination (with Next Cursor support!) + Bulk selection bar (`Bulk TTL`, `Bulk Copy to DB`, `Bulk Delete`, `Flush DB` with confirmation).
  - *Key Detail Sheet (`RRRedisKeyDetailSheet`)*: Structured editors per Redis data type (`String` raw text, `Hash` field/value rows, `List` indexed items, `Set` members, `ZSet` member+score pairs), TTL editor, `Rename`, `Clone to key/DB`, `Delete`.
- **CLI & Pipeline**:
  - Clean monospace command composer (`imePadding()`), single-command preset chips, History strip, Batch Pipeline script editor with `MULTI / EXEC` atomic toggle, real CommandSecurityGuard notice explaining restricted destructive commands (`FLUSHALL`/`EVAL`/`CONFIG`), output terminal log with ms latency.
- **Snippets**: Load, create (`POST /api/cli/snippets`), and delete (`DELETE /api/cli/snippets/:id`) synced Hub snippets.
- **DB Insights**: Calls real `db_analyze` and renders keyspace distribution bars.

---

## 6. More Directory + Sub-Screens
Categorized cleanly under **Infrastructure**, **Data Management**, **Cloud Integrations**, **Account & Security**, **System**, with Search bar + Recent destinations:
- **PerformanceScreen**: P50/P95/P99 latency cards, Waterfall breakdown, Range selector & real sample chart, 20x E2E Probe, DB Analyzer, HotCache stats/flush, Reset metrics, Redis Slowlog viewer + reset.
- **ReliabilityScreen**: Open/Resolved alerts, Ack/Resolve/Mute/Bulk Resolve/Simulate incident, Alert Thresholds + Webhook save & Test Webhook.
- **BackupsScreen**: Split cleanly into `On-Device RRB3` (Create, Verify SHA-256 + AEAD tag, Restore with journal confirmation, Offsite S3/R2 DR settings) AND `Hub Cloud Backups` (View remote backups, Verify, Restore, Cloud Snapshot create/delete, Backup Retention Policy).
- **ActivityLogsScreen**: Tabs for `Local Audit` (search + clear + export/share), `Hub Activity` (category filters + search + trace correlation ID lookup), `Hub Errors` (resolve single/all, delete, clear all).
- **TokensAndAppsScreen**: 4 complete sub-tabs:
  1. `Databases`: DB 0–31 live key counts, configure DB label/description, quick-provision, DB ping, DB clone.
  2. `API Tokens`: Create `jrt_` token with scoped DBs/role/prefix/rate-limit, Verify URI tool, Pause/Resume, Rotate, Toggle Role, Revoke (one-time secret display + copy button).
  3. `Connected Apps`: Live SDK clients list, Ping app, Ping All, Broadcast Notice, Kick single/all.
  4. `IP Firewall`: Strict allowlist switch, Block/Allow/Unblock IPs.
- **IntegrationsScreen**: Sub-tabs:
  1. `Render Cloud`: Node cards, Keep-Alive switch, Ping Now, Deploy Hook editor, Memory Tune selector, Redeploy, `rrc_` Cloud Credentials create/rotate/revoke.
  2. `GitHub Workflows`: Status, PAT connect/disconnect, Launch, Blue-Green Rotate, Pause/Resume Pool, Workflow runs list with Cancel/Logs/Purge Stale/Reconcile, Health score.
  3. `Bridge & DLQ`: Bridge ops buffer telemetry + Dismiss/Clear DLQ entries.
- **AccountSecurityScreen**: Profile overview & display name update, **Email Verification OTP** workflow, Security Threat Shield, Active Sessions (view + revoke individual + revoke others), Telegram/Webhook/Email notification config + test, Change Password, Export User Data, Panic Revoke All Tokens, Permanent Account Self-Delete.
- **SupportScreen**: Summary KPIs, Submit Support Ticket (category + priority), clickable Ticket Rows opening **Full Conversation Thread + Reply Composer**.
- **PermissionCenterScreen**: Dedicated granular Category A–E Permission Center + Battery Management Dashboard + Android 15/16 FGS & Boot honesty panel.
- **SettingsScreen**: Operating Mode switcher, Shortcut to Permission Center, Hardware Diagnostics link, Local Redis & Thermal Guard slider, Remote Hub Node Settings Sync + Telemetry Wipe + Master Password Rotate, Personal BYO MongoDB (Test/Save/Remove), Central Hub HTTPS Endpoint config.
- **HardwareDiagnosticsScreen**: Complete native Battery, Network (`App vs Device`), CPU, RAM & Storage diagnostics dashboard.
