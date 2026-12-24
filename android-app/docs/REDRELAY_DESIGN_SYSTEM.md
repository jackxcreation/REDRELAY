# RedRelay Android Design System (`v2.0`)

**Product:** RedRelay Android (`com.redrelay.android`)  
**Platform:** Native Jetpack Compose + Material 3  
**Product Personality:** Technical, reliable, structured, fast, and calm — built for Redis infrastructure operators, never a gaming HUD or decorative crypto template.

---

## 1. Design Token Specification

### 1.1 Color Tokens (Dark-First Surface Hierarchy)
| Token | Hex | Semantic Usage |
|---|---|---|
| `BgRoot` | `#090C12` | Application canvas root across all screens |
| `SurfacePrimary` | `#111722` | Grouped list containers, inset rails, secondary regions |
| `SurfaceSecondary` | `#171F2C` | Interactive selection fills, filter bar backing, inline code strips |
| `SurfaceElevated` | `#202A39` | Selective focal hero panel, bottom sheets, dialogs, tooltips |
| `Border` | `#293448` | Selective crisp 1dp border on inputs, active chips, focal panels |
| `Divider` | `#192232` | 1dp hairline separator between flat rows and grouped list items |
| `Crimson` | `#FF405E` | Brand identity mark & primary actions only |
| `CrimsonPressed` | `#DC2B49` | Pressed state for primary CTA |
| `Success` | `#16C784` | Confirmed healthy Redis engine, online node, verified check |
| `Info` | `#38BDF8` | Telemetry metrics, network throughput/RTT traces, informational links |
| `Warning` | `#F5A524` | Degraded health, reconnecting retry, optional permission needed |
| `Danger` | `#F04452` | Actual error state, destructive action, thermal hard cutoff |
| `TextPrimary` | `#F5F7FA` | Headlines, primary row labels, metric values |
| `TextSecondary` | `#A3AEBD` | Descriptions, subtitles, table headers |
| `TextTertiary` | `#748094` | Muted metadata, timestamps, disabled labels |

Color usage guardrails:
- **Never** assign random colors to primary tabs.
- **Never** pulse green when state is offline, unlinked, or reconnecting.
- Keep `Crimson` strictly for primary CTAs and RedRelay brand elements.

### 1.2 Typography Scale & Tabular Alignment
- **Page / Hero Display:** `22.sp`, Bold (`FontWeight.Bold`), lineHeight `28.sp`, only on top-level headers/welcome hero.
- **Section Title (`titleLarge` / `titleMedium`):** `17.sp` / `15.sp` SemiBold — clean sentence case (no universal ALL-CAPS).
- **Body (`bodyLarge` / `bodyMedium` / `bodySmall`):** `14.sp` / `13.sp` / `12.sp`, crisp contrast `#F5F7FA` and `#A3AEBD`, wraps cleanly at `360dp` and `fontScale = 1.3`.
- **Monospace Telemetry & CLI (`labelMedium` / `FontFeatureSettings = "tnum"`):** `12.sp` / `11.sp` monospace with tabular figures so counters, millisecond latencies, Redis keys, and byte totals never jitter horizontally.

### 1.3 Spacing Rhythm
- `xs = 4.dp` (micro label gap)
- `sm = 8.dp` (compact inline spacing)
- `md = 12.dp` (intra-component spacing)
- `lg = 16.dp` (default screen horizontal margin & card padding)
- `section = 20.dp` (vertical separation between content groups)
- `major = 24.dp` (major section transition)
- `xl = 32.dp` (top-level onboarding spacing)

### 1.4 Shape & Elevation Rules
- Small controls, filter chips, small badges: `8.dp`
- Inputs, primary/secondary buttons, segmented tabs: `10.dp`
- Grouped list strips & compact metric tiles: `12.dp`
- Focal hero panel & modal bottom sheets: `16.dp`–`20.dp`
- Status indicators: `CircleShape`
- **No glowing 24dp borders** stacked inside `LazyColumn` items.

---

## 2. Content Treatments (Replacing Universal Cards)

Instead of wrapping every block in `RrSurface()`, screens alternate purposefully among 9 structural treatments:

1. **Flat Content Section**: Direct on `#090C12` background with `SectionHeader` + hairline `RRDivider`. Zero box borders.
2. **Grouped List Section**: Single cohesive `#111722` (`12.dp` radius) strip holding rows separated internally by `1.dp` `#192232` hairlines (used for Fleet nodes, More directory groups, Key Browser rows, Audit items, Permission items).
3. **Divider-Separated Settings (`RRSystemSettingRow`)**: Full-width interactive settings rows with clean trailing toggles/chevrons separated by hairlines.
4. **Compact Metric Tiles (`RRMetricTile`)**: Subtle surface (`#111722`) with clean top hairline or left accent bar, generous vertical wrap flexibility (NO fixed `heightIn` clipping at `1.3x` font scale).
5. **Selective Elevated Feature Panel**: Reserved for at most ONE primary status focal panel per primary screen (e.g. Overview System Health bar, Local Node Engine Supervisor).
6. **Interactive Visualization (`RRChartPanel`)**: Full-width `#111722` canvas region with real range filter pills, axes/grid, scrub crosshair tooltip, and honest empty/insufficient-sample messaging.
7. **Contextual Bottom Action Sheets (`RRBottomSheet`)**: Node actions, Redis key inspectors, Fleet filters/sort, Confirmation modals — keeps lists clean and uncrowded.
8. **Expandable Detail Drawers**: Smooth inline `animateContentSize` disclosures for Connection Doctor checks, CPU core frequencies, Thermal zones, and Keyspace breakdown.
9. **Inline Semantic Banners (`RRAlertBanner`)**: Flat left-accented alert bars for errors, offline guidance, and action feedback.
