# RedRelay Android Motion Specification

Motion must communicate **system state, spatial hierarchy, and direct manipulation** — never perpetual full-screen eye candy.

---

## 1. Shared Motion Tokens (`RrMotionTokens`)

| Interaction Category | Token Name | Duration / Spring | Easing |
|---|---|---|---|
| Press feedback | `PressDurationMs` | `120 ms` (`scale = 0.975f`) | `FastOutSlowInEasing` |
| Icon & status tint | `IconStateMs` | `160 ms` | `FastOutSlowInEasing` |
| Small content swap | `ContentSwapMs` | `180 ms` | `FastOutSlowInEasing` |
| Screen / tab transition | `ScreenTransitionMs` | `240 ms` | `FastOutSlowInEasing` |
| Expand / collapse section | `ExpandCollapseMs` | `260 ms` | `Spring(DampingRatioNoBouncy, StiffnessMediumLow)` |
| Bottom sheet slide | `BottomSheetMs` | `300 ms` | `FastOutSlowInEasing` |
| Onboarding & chart reveal | `RevealMs` | `420 ms` | `FastOutSlowInEasing` |

---

## 2. State-Driven Component Rules

### 2.1 Connection & Node Health (`RRConnectionIndicator`)
- **Connected / Healthy**: Crisp solid green dot + single entrance settle ring; **NO** perpetual full-speed blinking when static, keeping mid-range GPUs idle.
- **Connecting / Starting**: Determinate or smooth orbital arc shimmer (`1100 ms`).
- **Reconnecting / Retry**: Amber indicator with gentle `1300 ms` breath strictly confined to the 10dp indicator dot.
- **Disconnected**: Static `#748094` muted ring — zero animation.
- **Error / Thermal Cutoff**: High-contrast crimson warning ring + instant state change.

### 2.2 Button Feedback (`RRButtonPrimary`)
Supports explicit enum `RrActionState`:
- `Idle`: Standard brand fill.
- `Pressed`: Tactile `0.975f` spring press + haptic.
- `Loading`: Width/shape preserved while inline spinner replaces icon smoothly (`AnimatedContent`).
- `Success`: Brief `#16C784` check confirmation feedback (`180 ms`).
- `Failure`: Brief `#F04452` tint / error icon transition.
- `Disabled`: Reduced opacity `#202A39` surface, no elevation/press scale.

### 2.3 Splash Reveal (`RedRelayOpeningSequence`)
- Crisp 3-tier isometric stack expansion (`Spring(damping = 0.72f)`), orbital precision ring settle, smooth fade of wordmark + readiness pill (`<= 950 ms` minimum duration), immediate handoff once `/health` & `/api/auth/me` complete, and tap-to-skip once initialized.

### 2.4 Charts (`RRChartPanel`)
- Initial `animateFloatAsState` progress `0f -> 1f` (`420 ms`) draws line reveal + area alpha fade cleanly ONCE when samples arrive or range changes.
- Supports horizontal drag / touch crosshair scrubbing displaying a monospace readout badge.
- Zero `infiniteRepeatable` background loops on idle charts.

### 2.5 Reduced Motion Accessibility
- `rememberReducedMotion()` reads `Settings.Global.ANIMATOR_DURATION_SCALE == 0f` AND observes live `ContentObserver` updates.
- When true: durations drop to `0 ms` / immediate snap transitions, spring oscillations disable, opening reveal skips straight to settled logo (`200 ms`).
