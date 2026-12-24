# RedRelay Android Navigation Architecture

## 1. Dual Navigation Structure

### 1.1 Unauthenticated Shell (`AuthRoute`)
- `AuthRoute.Welcome`
- `AuthRoute.Login`
- `AuthRoute.Signup`
- `AuthRoute.ForgotPassword`

Transitioning into authenticated state preserves seamless continuity and clears stale banner errors. Switching Operating Mode is available directly on `Welcome`, `Local`, and `Settings`.

### 1.2 Authenticated Shell (`PrimaryTab` — 5 Fixed Top-Level Destinations)
Never exceed 5 primary tabs on compact widths (`< 600.dp`):
1. **`Overview`** (`PrimaryTab.OVERVIEW`) — Global Hub + Fleet + Active Node command center.
2. **`Fleet`** (`PrimaryTab.FLEET`) — Remote nodes list -> pushes `NodeDetail(nodeId)`.
3. **`Local`** (`PrimaryTab.LOCAL_NODE`) — Phone Edge Node supervisor (or clean Controller-Only info card + Diagnostics shortcut).
4. **`Redis`** (`PrimaryTab.REDIS`) — Dual-target (Remote Hub Relay / Local Device) Studio.
5. **`More`** (`PrimaryTab.MORE`) — Categorized feature directory + all operational tools.

### 1.3 Adaptive Window Classes
- **Compact Phones (`< 600.dp` width, e.g., `360dp`, `393dp`, `412dp`)**:
  - Compact docked bottom navigation bar (`RRBottomNavigation`, ~64dp content height + system navigation inset, animated capsule indicator, crisp 16–18dp icon + 11sp label, zero unnecessary outer floating box margins that consume vertical viewport).
- **Medium (`600.dp .. 839.dp`)**:
  - Left `RRNavigationRail` + centered main content constrained to `maxWidth = 900.dp`.
- **Expanded / Tablets (`>= 840.dp`)**:
  - Persistent compact `RRNavigationDrawer` rail with workspace summary + two-pane capability cleanly sized to readable `maxWidth = 960.dp`.

---

## 2. Complete `MoreRoute` Directory Architecture

`MoreMenuScreen` renders a searchable, categorized directory with **Recently Visited** shortcuts at top:

| Category | Route Identifier | Destination |
|---|---|---|
| Infrastructure | `MoreRoute.Performance` | Performance & Latency |
| Infrastructure | `MoreRoute.Reliability` | Alerts & Reliability |
| Infrastructure | `MoreRoute.ActivityLogs` | Activity, Errors & Trace |
| Infrastructure | `MoreRoute.Backups` | Backups & Vault (Local + Cloud) |
| Data Management | `MoreRoute.TokensAndApps` | Databases (0–31), Tokens, Apps & Firewall |
| Cloud Integrations | `MoreRoute.Integrations` | Render Cloud, GitHub Workflows & Bridge DLQ |
| Account & Security | `MoreRoute.AccountSecurity` | Profile, Threats, Sessions & Recovery |
| System | `MoreRoute.Permissions` | Android Permission Center |
| System | `MoreRoute.Diagnostics` | Battery, Network & Hardware Diagnostics |
| System | `MoreRoute.Settings` | Node Settings, Privacy, BYO MongoDB & Hub URL |
| System | `MoreRoute.Support` | Support Tickets & SDK Quickstart |
| Compatibility | `MoreRoute.LegacyWebFallback` | Optional Web Compatibility View |

---

## 3. State Retention, Back Navigation & Deep Links

- **Tab State Retention**: `activeTab`, `inspectedFleetNodeId`, `moreRoute`, and `recentMoreRoutes` are held in state above the animated tab switcher (`rememberSaveable` for primitives) so rapid switching between tabs does not lose inspected nodes or forms.
- **Tapping Active Tab**:
  - Tapping `Fleet` while inspecting `NodeDetail` pops back to Fleet list.
  - Tapping `More` while inside a sub-screen pops cleanly back to `MoreMenuScreen`.
- **System BackHandler Hierarchy**:
  1. Modal bottom sheet / confirmation dialog dismisses first.
  2. `Fleet -> NodeDetail` pops to `Fleet`.
  3. `More -> SubScreen` pops to `MoreMenuScreen`.
  4. Non-Overview tab returns to `Overview` before exiting activity.
- **Custom Scheme Deep Links (`redrelay://...`)**:
  - `redrelay://overview` -> `PrimaryTab.OVERVIEW`
  - `redrelay://fleet` / `redrelay://fleet/<nodeId>` -> `PrimaryTab.FLEET` (+ pre-select & open node if signed in)
  - `redrelay://local` -> `PrimaryTab.LOCAL_NODE`
  - `redrelay://redis` -> `PrimaryTab.REDIS`
  - `redrelay://permissions` -> `PrimaryTab.MORE` -> `MoreRoute.Permissions`
  - `redrelay://diagnostics` -> `PrimaryTab.MORE` -> `MoreRoute.Diagnostics`
  - `redrelay://backups` -> `PrimaryTab.MORE` -> `MoreRoute.Backups`
  - `redrelay://support` -> `PrimaryTab.MORE` -> `MoreRoute.Support`
  - `redrelay://pair?code=...` -> stores pending pair code and opens Local / Fleet handler cleanly.
