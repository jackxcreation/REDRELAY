(function () {
  "use strict";

  let activeGuide = "termux";
  let activePcOs = "windows";
  const PROG_KEY = "rr_setup_progress_v2";

  const ICONS = {
    termux: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2" width="14" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>',
    render: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg>',
    github: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9 12l2 2 4-4"/></svg>',
    pc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
    chev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>'
  };

  function loadProgress() {
    try { return JSON.parse(localStorage.getItem(PROG_KEY) || "{}"); } catch { return {}; }
  }

  function saveProgress(map) {
    try { localStorage.setItem(PROG_KEY, JSON.stringify(map)); } catch {}
  }

  function stepKey(plat, idx) {
    return plat + ":" + idx;
  }

  function renderFlowStrip(nodes) {
    return '<div class="rr-tut-flow">' +
      nodes.map((n, i) => {
        const wire = i < nodes.length - 1 ? '<div class="rr-tut-wire" aria-hidden="true"></div>' : "";
        return '<div class="rr-tut-flow-node">' +
          '<span class="rr-tut-flow-badge" style="background:' + n.bg + ';color:' + n.fg + ';border:1px solid ' + n.bd + ';">' + window.esc(n.badge) + "</span>" +
          '<div class="rr-tut-flow-title">' + window.esc(n.title) + "</div>" +
          '<div class="rr-tut-flow-sub">' + window.esc(n.sub1) + "<br/>" + window.esc(n.sub2) + "</div>" +
        "</div>" + wire;
      }).join("") +
    "</div>";
  }

  function buildShowcase(plat, hubOrigin) {
    const cleanHost = hubOrigin.replace(/^https?:\/\//, "");
    if (plat === "termux") {
      return '<div class="rr-tut-showcase">' +
        '<div class="rr-mockup-card">' +
          '<div class="rr-mockup-bar"><span class="rr-mockup-dots"><span></span><span></span><span></span></span><span>ANDROID APPS REQUIRED (F-DROID ONLY)</span><span class="badge b-green">3 APPS</span></div>' +
          '<div class="rr-mockup-body">' +
            '<div class="rr-app-row"><div><strong>1. Termux (F-Droid Build)</strong><span>Core Linux shell for Node.js + Local Redis 7/8</span></div><span class="badge b-green">REQUIRED</span></div>' +
            '<div class="rr-app-row"><div><strong>2. Termux:API (F-Droid)</strong><span>Reads Battery, Thermal Temp &amp; 5G/Wi-Fi telemetry</span></div><span class="badge b-cyan">TELEMETRY</span></div>' +
            '<div class="rr-app-row"><div><strong>3. Termux:Boot (F-Droid)</strong><span>Auto-starts your Redis server after phone restart</span></div><span class="badge b-purple">24x7 BOOT</span></div>' +
            '<div class="alert alert-err mt-8" style="margin-bottom:0;font-size:12px;">Do NOT install Termux from Google Play Store — Play Store keys conflict with Termux:API &amp; Termux:Boot. Always use F-Droid!</div>' +
          "</div>" +
        "</div>" +
        '<div class="rr-mockup-card">' +
          '<div class="rr-mockup-bar"><span class="rr-mockup-dots"><span></span><span></span><span></span></span><span>WHAT YOU WILL SEE IN TERMUX</span><span class="badge b-cyan">LIVE PREVIEW</span></div>' +
          '<div class="rr-mockup-body">' +
            '<div class="rr-term-preview">' +
              '<span class="t-p">~ $</span> npm install -g redrelay@latest\n' +
              '<span class="t-c">[1/6]</span> Verifying Official F-Droid Termux...\n' +
              '<span class="t-g">  OK:</span> Verified Official F-Droid Termux (v0.118.3)\n' +
              '<span class="t-c">[2/6]</span> Checking OpenSSL &amp; Redis packages...\n' +
              '<span class="t-g">  OK:</span> Auto-healed &amp; verified Redis server\n' +
              '<span class="t-c">[5/6]</span> Opening Chrome -> Tap <strong>Add &amp; Connect</strong>\n' +
              '<span class="t-g">  APPROVED!</span> Linked to @you (Node: nd_xxxx)\n' +
              '<span class="t-p">~ $</span> redrelay status\n' +
              '  Daemon     : <span class="t-g">RUNNING (PID 24885)</span>\n' +
              '  WSS Uplink : <span class="t-g">CONNECTED</span>\n' +
            "</div>" +
          "</div>" +
        "</div>" +
      "</div>";
    }

    if (plat === "render") {
      return '<div class="rr-tut-showcase">' +
        '<div class="rr-mockup-card">' +
          '<div class="rr-mockup-bar"><span class="rr-mockup-dots"><span></span><span></span><span></span></span><span>RENDER DASHBOARD SETTINGS MAP</span><span class="badge b-cyan">EXACT FIELDS</span></div>' +
          '<div class="rr-mockup-body">' +
            '<div class="rr-app-row"><div><strong>Service Type &amp; Runtime</strong><span>Web Service · Node 20 (Singapore / Nearest Region)</span></div><span class="badge b-cyan">NODE 20</span></div>' +
            '<div class="rr-app-row"><div><strong>Build Command</strong><span class="mono">npm install redrelay@latest</span></div><span class="badge b-green">BUILD</span></div>' +
            '<div class="rr-app-row"><div><strong>Start Command</strong><span class="mono">npx redrelay start</span></div><span class="badge b-green">START</span></div>' +
            '<div class="rr-app-row"><div><strong>Environment Variable</strong><span class="mono">REDRELAY_CLOUD_KEY=rrck_...</span></div><span class="badge b-purple">SECRET</span></div>' +
          "</div>" +
        "</div>" +
        '<div class="rr-mockup-card">' +
          '<div class="rr-mockup-bar"><span class="rr-mockup-dots"><span></span><span></span><span></span></span><span>AUTO KEEP-ALIVE &amp; BOOT LOGS</span><span class="badge b-green">5m PING</span></div>' +
          '<div class="rr-mockup-body">' +
            '<div class="rr-term-preview">' +
              '<span class="t-c">[RedRelay Render]</span> Listening on $PORT (/_redrelay/ping)\n' +
              '<span class="t-c">[RedRelay Render]</span> Bootstrapping with ' + window.esc(cleanHost) + '...\n' +
              '<span class="t-g">[RedRelay Render]</span> Auto-paired! Zero Chrome approval needed\n' +
              '<span class="t-g">[RedRelay Render]</span> Local Redis UP + ACL rr_admin/rr_runtime\n' +
              '<span class="t-g">[Hub Keep-Alive]</span> GET /_redrelay/ping -> <span class="t-g">200 PONG (42ms)</span>\n' +
              '<span class="t-y">Tip:</span> Pair Render as Standby in Devices -> Auto-Failover!\n' +
            "</div>" +
          "</div>" +
        "</div>" +
      "</div>";
    }

    if (plat === "github") {
      return '<div class="rr-tut-showcase">' +
        '<div class="rr-mockup-card">' +
          '<div class="rr-mockup-bar"><span class="rr-mockup-dots"><span></span><span></span><span></span></span><span>ZERO-LOSS BLUE-GREEN HANDOVER</span><span class="badge b-brand">v3.9 SAFE</span></div>' +
          '<div class="rr-mockup-body">' +
            '<div class="rr-app-row"><div><strong>Phase 1 · Fence Slot A</strong><span>Redis ACL blocks writes (-@write) + captures immutable snapshot</span></div><span class="badge b-amber">FENCED</span></div>' +
            '<div class="rr-app-row"><div><strong>Phase 2 · Durable Bridge</strong><span>Live app writes buffer in MongoDB OpLog with atomic opIds</span></div><span class="badge b-brand">BRIDGED</span></div>' +
            '<div class="rr-app-row"><div><strong>Phase 3 · Hydrate Slot B</strong><span>Restores snapshot + replays Bridge via atomic Lua dedup</span></div><span class="badge b-green">LIVE</span></div>' +
          "</div>" +
        "</div>" +
        '<div class="rr-mockup-card">' +
          '<div class="rr-mockup-bar"><span class="rr-mockup-dots"><span></span><span></span><span></span></span><span>PER-SLOT SECRET ROTATION</span><span class="badge b-purple">AUTO-SYNC</span></div>' +
          '<div class="rr-mockup-body">' +
            '<div class="rr-term-preview">' +
              '<span class="t-c">Workflow File:</span> .github/workflows/redrelay-ci.yml (v3)\n' +
              '<span class="t-c">Slot A Secret:</span> REDRELAY_CLOUD_KEY_A (single-use)\n' +
              '<span class="t-c">Slot B Secret:</span> REDRELAY_CLOUD_KEY_B (single-use)\n' +
              '<span class="t-g">Safety Gate :</span> Slot B only promotes after Slot A\n' +
              '              proves serverFenced=true OR GitHub API\n' +
              '              confirms job status=completed.\n' +
            "</div>" +
          "</div>" +
        "</div>" +
      "</div>";
    }

    // PC + SDK showcase
    const osCmds = {
      windows: "# Option A: Docker Desktop (auto-detected)\n# Option B: Winget Native Redis:\nwinget install -e --id Redis.Redis\n# Option C: WSL2 Ubuntu:\nwsl sudo apt update && wsl sudo apt install -y redis-server",
      macos: "brew install redis\nnpm install -g redrelay@latest\nredrelay setup",
      linux: "sudo apt update && sudo apt install -y redis-server\nnpm install -g redrelay@latest\nredrelay setup"
    };
    return '<div class="rr-tut-showcase">' +
      '<div class="rr-mockup-card">' +
        '<div class="rr-mockup-bar">' +
          '<span class="rr-mockup-dots"><span></span><span></span><span></span></span>' +
          '<div class="chips" style="gap:4px;">' +
            '<button type="button" class="chip' + (activePcOs === "windows" ? " active" : "") + '" data-guide-os="windows" style="padding:3px 8px;font-size:11px;">Windows</button>' +
            '<button type="button" class="chip' + (activePcOs === "macos" ? " active" : "") + '" data-guide-os="macos" style="padding:3px 8px;font-size:11px;">macOS</button>' +
            '<button type="button" class="chip' + (activePcOs === "linux" ? " active" : "") + '" data-guide-os="linux" style="padding:3px 8px;font-size:11px;">Linux</button>' +
          "</div>" +
        "</div>" +
        '<div class="rr-mockup-body">' +
          '<div class="rr-term-preview">' + window.esc(osCmds[activePcOs] || osCmds.windows) + "</div>" +
          '<div class="mt-8 flex justify-between items-center"><span class="muted text-xs">Auto-configures silent OS background startup</span><button type="button" class="btn btn-ghost btn-xs" data-action="copy-raw" data-val="' + window.esc(osCmds[activePcOs] || osCmds.windows) + '">Copy OS Cmd</button></div>' +
        "</div>" +
      "</div>" +
      '<div class="rr-mockup-card">' +
        '<div class="rr-mockup-bar"><span class="rr-mockup-dots"><span></span><span></span><span></span></span><span>YOUR BACKEND APP (.env + server.js)</span><span class="badge b-green">1-LINE SDK</span></div>' +
        '<div class="rr-mockup-body">' +
          '<div class="rr-term-preview">' +
            '<span class="t-y"># .env (only 1 line needed!)</span>\n' +
            '<span class="t-g">REDRELAY_URI</span>=redrelay://jrt_xxx@' + window.esc(cleanHost) + '/0?node=nd_xxx\n\n' +
            '<span class="t-y">// server.js (drop-in ioredis adapter)</span>\n' +
            '<span class="t-c">const</span> { RedRelayIORedis } = <span class="t-p">require</span>("redrelay-sdk");\n' +
            '<span class="t-c">const</span> redis = <span class="t-c">new</span> RedRelayIORedis();\n' +
            '<span class="t-c">await</span> redis.set("session:1", "ok", "EX", 3600);\n' +
          "</div>" +
        "</div>" +
      "</div>" +
    "</div>";
  }

  function buildGuidesData() {
    const hubOrigin = location.origin || "https://redrelay.onrender.com";
    const cleanHost = hubOrigin.replace(/^https?:\/\//, "");
    return {
      termux: {
        badge: "BEGINNER FRIENDLY · FREE 24x7 HOSTING",
        time: "~3 min setup",
        title: "Android Termux — Turn Any Phone into a 24x7 Cloud Redis Server",
        summary: "Follow these 6 simple steps. Zero router port-forwarding needed — works on Jio/Airtel 5G & Wi-Fi behind CGNAT with automatic OpenSSL/Redis self-healing, F-Droid check, and battery-safe thermal guard.",
        flow: [
          { badge: "1 · PHONE", title: "F-Droid Termux", sub1: "Local Redis 7/8 + AOF", sub2: "rr_admin / rr_runtime ACL", bg: "rgba(16,185,129,0.16)", fg: "#10b981", bd: "rgba(16,185,129,0.35)" },
          { badge: "2 · TUNNEL", title: "Outbound TLS WSS", sub1: "Zero Open Ports", sub2: "Bypasses 4G/5G CGNAT", bg: "rgba(56,189,248,0.16)", fg: "#38bdf8", bd: "rgba(56,189,248,0.35)" },
          { badge: "3 · HUB", title: "RedRelay Central Hub", sub1: cleanHost, sub2: "32 DBs · Alerts · Backups", bg: "rgba(255,64,94,0.16)", fg: "#ff405e", bd: "rgba(255,64,94,0.35)" },
          { badge: "4 · APPS", title: "Your Backend / SDK", sub1: "1-Line REDRELAY_URI", sub2: "RedRelayIORedis / HTTP", bg: "rgba(167,139,250,0.16)", fg: "#a78bfa", bd: "rgba(167,139,250,0.35)" }
        ],
        steps: [
          {
            title: "Install the 3 Official F-Droid Apps on Your Phone",
            tag: "F-DROID ONLY", tagCls: "b-green", shell: "F-DROID LINKS",
            desc: "Download and install Termux, Termux:API, and Termux:Boot from F-Droid. After installing, open Termux:Boot once (so Android activates boot receivers) and set Battery to Unrestricted for Termux.",
            cmd: "https://f-droid.org/packages/com.termux/\nhttps://f-droid.org/packages/com.termux.api/\nhttps://f-droid.org/packages/com.termux.boot/",
            expected: "All 3 apps appear on your phone and Termux opens to a clean '~ $' prompt.",
            verify: "Android Settings -> Apps -> Termux -> Battery -> Unrestricted."
          },
          {
            title: "Install Node.js LTS & RedRelay (Automatic Setup)",
            tag: "ONE COMMAND", tagCls: "b-cyan", shell: "TERMUX BASH",
            desc: "Paste this into Termux and press Enter. RedRelay's postinstall automatically checks F-Droid, updates/installs OpenSSL + Redis (auto-healing any libssl ABI mismatch), creates Termux:Boot auto-start, and begins browser pairing.",
            cmd: "pkg update -y && pkg upgrade -y && pkg install -y nodejs-lts\nnpm install -g redrelay@latest",
            expected: "You will see steps [1/6] to [6/6] run automatically and display a Pairing Code like RR-XXXX-XXXX.",
            verify: "If npm skips postinstall scripts (allowScripts warning), simply run Step 3 right below."
          },
          {
            title: "Run Manual Setup (Only if Step 2 Skipped Auto-Setup)",
            tag: "AUTO-HEAL FALLBACK", tagCls: "b-purple", shell: "TERMUX BASH",
            desc: "If you did not see the [1/6]..[6/6] setup wizard after npm install, run redrelay setup. It runs the exact same automated installer, upgrades outdated Termux packages, and fixes Redis/OpenSSL linker errors.",
            cmd: "redrelay setup",
            expected: "OK: Termux CLI packages & Redis verified (Redis server v=7.x / 8.x).",
            verify: "Zero manual pkg fixes needed — OpenSSL and Redis stay automatically synced."
          },
          {
            title: "Approve Your Phone in Chrome (One-Tap Pair)",
            tag: "AUTO BROWSER", tagCls: "b-green", shell: "TERMUX BASH (IF NEEDED)",
            desc: "Termux automatically launches Chrome via termux-open-url AND copies the Approve URL to your Android clipboard as backup. Sign in to RedRelay Hub, review your phone specs, and click 'Add & Connect'.",
            cmd: "redrelay link",
            expected: "Termux prints: APPROVED! Credentials saved & linked to @yourname (Node: nd_xxxx).",
            verify: "If Chrome didn't pop up, simply paste your clipboard into Chrome's address bar."
          },
          {
            title: "Verify Live Daemon, WSS Uplink & Backup",
            tag: "HEALTH CHECK", tagCls: "b-green", shell: "TERMUX BASH",
            desc: "Run these commands to confirm your background supervisor, local Redis, Hub WebSocket tunnel, and encrypted local backup are all green.",
            cmd: "redrelay status\nredrelay stats\nredrelay doctor --net",
            expected: "Daemon: RUNNING · WSS Uplink: CONNECTED · Redis Local: ONLINE · Hub RTT shown in ms.",
            verify: "Top header of this dashboard turns green with ● LIVE WSS and live Redis Memory."
          },
          {
            title: "Generate REDRELAY_URI & Connect Your Project",
            tag: "READY FOR APPS", tagCls: "b-brand",
            desc: "Now create a scoped jrt_ API token for your backend app. Copy the single REDRELAY_URI=... line into your .env file and test a live command right inside Web CLI!",
            navAction: { id: "open-tokens", label: "Open API Tokens & URIs" },
            expected: "One-time modal gives you a ready-to-paste REDRELAY_URI=redrelay://... line.",
            verify: "Open Web CLI -> run SET hello \"live\" EX 60 -> confirm OK response."
          }
        ],
        troubles: [
          { q: "Daemon shows STOPPED or phone kills Termux when screen locks?", a: "Go to Android Settings -> Apps -> Termux AND Termux:Boot -> Battery -> set to Unrestricted. Also run 'redrelay setup' to ensure Termux:Boot script is installed." },
          { q: "Browser did not auto-open during pairing?", a: "RedRelay automatically copies the Approve URL to your Android clipboard and prints it in Termux. Paste it into Chrome, or grant 'Display over other apps' permission to Termux." },
          { q: "Redis says libssl.so / CANNOT LINK EXECUTABLE?", a: "Run 'redrelay setup' (v3.2.2+ auto-heals this automatically) or manually run: pkg update -y && pkg upgrade -y && pkg install -y openssl redis && redrelay restart" },
          { q: "How do I see live logs or create a manual backup?", a: "Use 'redrelay logs' for live agent logs, 'redrelay logs redis' for Redis logs, 'redrelay backup create' for an encrypted RDB backup, and 'redrelay restart' to cleanly reboot." }
        ]
      },
      render: {
        badge: "ZERO-TOUCH CLOUD CONTAINER",
        time: "~2 min setup",
        title: "Render Cloud — Auto-Paired Cloud Redis with 5-Min Keep-Alive",
        summary: "Deploy a cloud Redis node on Render in 5 clicks — zero manual browser approval. Render authenticates via a service-scoped REDRELAY_CLOUD_KEY and Central Hub pings /_redrelay/ping every 5 minutes.",
        flow: [
          { badge: "1 · KEY", title: "Scoped Cloud Key", sub1: "REDRELAY_CLOUD_KEY", sub2: "Isolated per service", bg: "rgba(167,139,250,0.16)", fg: "#a78bfa", bd: "rgba(167,139,250,0.35)" },
          { badge: "2 · RENDER", title: "Render Web Service", sub1: "npx redrelay start", sub2: "Local Redis + $PORT", bg: "rgba(56,189,248,0.16)", fg: "#38bdf8", bd: "rgba(56,189,248,0.35)" },
          { badge: "3 · KEEP-ALIVE", title: "5-Min Ping-Pong", sub1: "GET /_redrelay/ping", sub2: "Auto-registered on Hub", bg: "rgba(16,185,129,0.16)", fg: "#10b981", bd: "rgba(16,185,129,0.35)" },
          { badge: "4 · HA FLEET", title: "Failover Ready", sub1: "Live RAM/CPU/Logs", sub2: "Standby for Phone Node", bg: "rgba(255,64,94,0.16)", fg: "#ff405e", bd: "rgba(255,64,94,0.35)" }
        ],
        steps: [
          {
            title: "Create a Service-Scoped REDRELAY_CLOUD_KEY",
            tag: "HUB CREDENTIAL", tagCls: "b-purple",
            desc: "Open the '+ Link' modal, switch to 'Render Cloud (Auto)', type a service name (like render-redis-1), and click 'Create Scoped Key'. Copy the generated REDRELAY_CLOUD_KEY=... line.",
            navAction: { id: "open-link-render", label: "Open Link -> Render Cloud Tab" },
            expected: "Hub displays a masked scoped key (rrck_...) with 2-phase rotation & instant revoke.",
            verify: "Always create one separate key per Render service for clean isolation."
          },
          {
            title: "Create a Minimal Repo with package.json",
            tag: "GITHUB REPO", tagCls: "b-cyan", shell: "package.json",
            desc: "Create a small private GitHub repo (or use an existing Node repo) containing this package.json so Render deploys cleanly.",
            cmd: '{\n  "name": "redrelay-render-node",\n  "private": true,\n  "dependencies": {\n    "redrelay": "^3.2.2"\n  }\n}',
            expected: "GitHub repo contains package.json on the main branch.",
            verify: "Select Node 20 runtime and Singapore (or nearest) region in Render."
          },
          {
            title: "Set Render Build & Start Commands",
            tag: "RENDER CONFIG", tagCls: "b-green", shell: "RENDER SERVICE SETTINGS",
            desc: "In Render Dashboard -> New Web Service -> connect your repo and set these exact commands. RedRelay automatically detects RENDER=true and builds rootless Redis if needed.",
            cmd: "Build Command : npm install redrelay@latest\nStart Command : npx redrelay start",
            expected: "Render build finishes cleanly and binds $PORT for /_redrelay/ping.",
            verify: "Do NOT hardcode PORT — Render injects $PORT automatically."
          },
          {
            title: "Add Render Environment Variables & Deploy",
            tag: "ENV VARS", tagCls: "b-amber", shell: "RENDER ENVIRONMENT",
            desc: "Open Render -> Environment and paste your scoped key and Hub URL. Render automatically supplies RENDER_EXTERNAL_URL and RENDER_SERVICE_ID.",
            cmd: "REDRELAY_CLOUD_KEY=rrck_<paste_your_scoped_key>\nREDRELAY_HUB_URL=" + hubOrigin,
            expected: "Within ~60s, logs show: [RedRelay Render] Auto-paired & approved! Node LIVE!",
            verify: "Open Devices & Fleet -> confirm cyan RENDER badge & click 'Ping Pong Now'."
          },
          {
            title: "(Optional) Set Render as Auto-Failover Standby",
            tag: "HIGH AVAILABILITY", tagCls: "b-brand",
            desc: "Want zero downtime if your Android phone loses battery or internet? Go to Devices & Fleet, select your Phone node, pick your Render node as Standby in Auto-Failover, and click Save.",
            navAction: { id: "open-devices", label: "Open Devices & Fleet" },
            expected: "Phone node shows green HA READY badge and mirrors snapshots to Hub.",
            verify: "Your apps never change .env — Hub switches routing transparently!"
          }
        ],
        troubles: [
          { q: "Render node shows Offline after 15 minutes?", a: "Verify RENDER_EXTERNAL_URL is available on Render so Central Hub registers https://<your-service>.onrender.com/_redrelay/ping for 5-minute keep-alive pings." },
          { q: "How do I rotate a leaked Render key without downtime?", a: "Open + Link -> Render Cloud -> click '2-Phase Rotate'. Update Render's REDRELAY_CLOUD_KEY and redeploy — the old key stays valid until the new deploy authenticates, then auto-retires." },
          { q: "Render build fails compiling Redis?", a: "Ensure Node 20 Linux runtime is selected (not Docker without gcc/make), or provide REDRELAY_REDIS_BIN_URL + REDRELAY_REDIS_BIN_SHA256." }
        ]
      },
      github: {
        badge: "BLUE-GREEN EPHEMERAL CLOUD POOL",
        time: "~4 min setup",
        title: "GitHub Actions Cloud — Blue-Green Rotation & Emergency Backup",
        summary: "Run an automated ephemeral GitHub Actions Redis pool with physical Redis ACL fencing, immutable encrypted Hub snapshots, durable MongoDB OpLog bridging, and authoritative GitHub API termination checks.",
        warning: "GitHub ToS Notice: Continuous 24x7 database hosting on GitHub Actions can violate GitHub Terms of Service. Use GitHub Cloud for emergency failover bursts or CI/testing, and use Android Termux, PC, or Render for 24x7 primary hosting.",
        flow: [
          { badge: "SLOT A · OLD", title: "Fenced Runner", sub1: "ACL (-@write) Proof", sub2: "Immutable Snapshot", bg: "rgba(245,158,11,0.16)", fg: "#f59e0b", bd: "rgba(245,158,11,0.35)" },
          { badge: "HUB · BRIDGE", title: "Durable OpLog", sub1: "Buffers Live Writes", sub2: "MongoDB Checkpoints", bg: "rgba(255,64,94,0.16)", fg: "#ff405e", bd: "rgba(255,64,94,0.35)" },
          { badge: "SLOT B · NEW", title: "Warm Runner", sub1: "Strict Restore + Lua", sub2: "Verified Route Commit", bg: "rgba(16,185,129,0.16)", fg: "#10b981", bd: "rgba(16,185,129,0.35)" },
          { badge: "ZERO SPLIT-BRAIN", title: "Verified Stop", sub1: "serverFenced=true OR", sub2: "GitHub API Completed", bg: "rgba(56,189,248,0.16)", fg: "#38bdf8", bd: "rgba(56,189,248,0.35)" }
        ],
        steps: [
          {
            title: "Connect Your GitHub Account (OAuth or Scoped PAT)",
            tag: "INTEGRATION", tagCls: "b-purple",
            desc: "Open GitHub Workflows in the sidebar, scroll to the GitHub Cloud Orchestrator card, and connect via OAuth or a repo-scoped Personal Access Token. Hub automatically creates your private runner repo and hardened workflow (v3).",
            navAction: { id: "open-github", label: "Open GitHub Workflows Tab" },
            expected: "Orchestrator shows Connected (@your-github-user) and private repo redrelay-cloud-runner.",
            verify: "Workflow pins exact redrelay@3.2.2, uses contents:read, and dynamically selects slot A/B secrets."
          },
          {
            title: "Configure Durable Bridge MongoDB (Recommended)",
            tag: "ZERO-LOSS", tagCls: "b-green",
            desc: "Paste a public TLS MongoDB Atlas URI into the Durable Bridge box and click 'Test Bridge Connection'. During runner handover gaps, live writes are persisted to MongoDB and replayed once via atomic Lua dedup.",
            expected: "Toast confirms: Bridge MongoDB ping OK! Policy set to persistent_mongodb.",
            verify: "Private/loopback IPs are automatically blocked for SSRF protection."
          },
          {
            title: "Enable Emergency Failover Backup for Phone/PC",
            tag: "AUTO-BACKUP", tagCls: "b-cyan",
            desc: "Toggle ON 'Use GitHub Cloud as Emergency Backup'. If your primary Android phone goes offline and no Render/PC standby is online, Hub automatically dispatches a GitHub runner and restores your latest verified snapshot.",
            expected: "Zero .env changes in your apps — REDRELAY_URI traffic routes seamlessly through Central Hub.",
            verify: "Every run is tracked by a unique wf_xxxx Workflow ID in Run History."
          },
          {
            title: "Launch Workflow & Browse Live Data",
            tag: "LIVE WORKSPACE", tagCls: "b-green",
            desc: "Click 'Launch Workflow' inside GitHub Workflows. Within ~45s, the runner boots, connects over WSS, and you can inspect live keys directly inside the GitHub Quick Data Browser.",
            expected: "Active Workflow ID badge turns green (LIVE) with live memory & key count.",
            verify: "Click 'Blue-Green Rotate' anytime to test zero-loss Slot A -> Slot B handover."
          },
          {
            title: "Safe Failback When Primary Phone Returns",
            tag: "FAILBACK", tagCls: "b-amber",
            desc: "When your Android Phone or PC reconnects, open Devices & Fleet -> Auto-Failover card and click 'Safe Failback'. Hub fences the cloud runner, syncs fresh keys back to your phone, and restores direct routing.",
            navAction: { id: "open-devices", label: "Open Auto-Failover Controls" },
            expected: "Toast confirms exact number of synced keys and primary returns to HA READY.",
            verify: "If MongoDB route commit ever fails, Hub aborts cutover and preserves the Bridge OpLog."
          }
        ],
        troubles: [
          { q: "Runner failed with 401 Invalid or revoked REDRELAY_CLOUD_KEY?", a: "Never click 'Re-run jobs' on an old GitHub run (GitHub bootstrap keys are strictly single-use!). Always click 'Launch Workflow' inside Central Hub so a fresh per-slot key is minted." },
          { q: "Handover aborted with HTTP 409 PREV_RUNNER_UNFENCED?", a: "Safety working as designed: the retiring runner disconnected without ACL fence proof or GitHub API completion. Wait a few seconds for GitHub Actions to mark the job completed, then retry." },
          { q: "Workflow dispatch returned 404 right after first connect?", a: "Make sure GitHub Actions are enabled on your private runner repo and wait 3 seconds — Hub automatically retries once after pushing workflow v3." }
        ]
      },
      pc: {
        badge: "DESKTOP / VPS + 1-LINE APP SDK",
        time: "~2 min setup",
        title: "Windows / macOS / Linux PC Node & Drop-In Node.js SDK",
        summary: "Turn any laptop, desktop, or Linux VPS into a private RedRelay node (auto-detects Native Redis, WSL2, or Docker Desktop), and connect any backend app with a single REDRELAY_URI line.",
        flow: [
          { badge: "1 · APP", title: "redrelay-sdk", sub1: "new RedRelayIORedis()", sub2: "Auto-reads REDRELAY_URI", bg: "rgba(255,64,94,0.16)", fg: "#ff405e", bd: "rgba(255,64,94,0.35)" },
          { badge: "2 · HUB", title: "Central Hub", sub1: "jrt_ Token Scopes", sub2: "Rate Limit + Idempotency", bg: "rgba(56,189,248,0.16)", fg: "#38bdf8", bd: "rgba(56,189,248,0.35)" },
          { badge: "3 · PC NODE", title: "redrelay@3.2.2", sub1: "Native / WSL2 / Docker", sub2: "Silent OS Auto-Start", bg: "rgba(16,185,129,0.16)", fg: "#10b981", bd: "rgba(16,185,129,0.35)" },
          { badge: "4 · BACKUP", title: "AES-256-GCM + S3", sub1: "Verified RRB3 RDB", sub2: "Optional Offsite S3 DR", bg: "rgba(167,139,250,0.16)", fg: "#a78bfa", bd: "rgba(167,139,250,0.35)" }
        ],
        steps: [
          {
            title: "Install RedRelay Globally (Node.js 20+)",
            tag: "WIN / MAC / LINUX", tagCls: "b-cyan", shell: "POWERSHELL / TERMINAL",
            desc: "Install redrelay globally. Setup automatically detects Native Redis, WSL2, or Docker Desktop, registers silent OS startup (Windows VBS, macOS LaunchAgent, Linux systemd), and opens your browser to approve.",
            cmd: "npm install -g redrelay@latest\n# If npm blocks postinstall scripts:\nredrelay setup",
            expected: "Browser opens automatically -> click Add & Connect -> daemon starts in background.",
            verify: "Run 'redrelay status' and confirm Daemon: RUNNING + WSS Uplink: CONNECTED."
          },
          {
            title: "Create a Scoped jrt_ Token & Copy REDRELAY_URI",
            tag: "ZERO-CONFIG ENV", tagCls: "b-green", shell: ".env",
            desc: "Open API Tokens & URIs in the sidebar, click '+ New API Token', pick allowed DBs (0-31), optional key prefix (e.g. app:), and role (readwrite / readonly). Paste the single output line into your project's .env file.",
            cmd: "REDRELAY_URI=redrelay://jrt_your_token@" + cleanHost + "/0?node=nd_your_node&app=backend",
            navAction: { id: "open-tokens", label: "Create Scoped REDRELAY_URI" },
            expected: "Token is HMAC-hashed in MongoDB and revealed once inside the copy modal.",
            verify: "Only 1 env variable carries your token, DB index, Hub host, and Node ID!"
          },
          {
            title: "Drop-In Node.js Integration (ioredis Compatible)",
            tag: "REDRELAY-SDK", tagCls: "b-brand", shell: "NODE.JS",
            desc: "Install redrelay-sdk in your backend project. RedRelayIORedis automatically reads process.env.REDRELAY_URI with built-in auto-pipelining, safe read retries, and explicit idempotent write safety.",
            cmd: 'npm install redrelay-sdk@latest\n\nconst { RedRelayIORedis } = require("redrelay-sdk");\nconst redis = new RedRelayIORedis(); // auto-reads process.env.REDRELAY_URI\nawait redis.set("user:1", JSON.stringify({ name: "Jack" }), "EX", 3600);\nconsole.log(await redis.get("user:1"));',
            expected: "Prints '{\"name\":\"Jack\"}' and your app appears live inside Connected Applications.",
            verify: "Open Overview -> Latency Waterfall to see real Hub/Net/Agent/Redis stage timings."
          },
          {
            title: "Need Python, cURL, REST or Raw WebSocket?",
            tag: "MULTI-LANGUAGE", tagCls: "b-purple",
            desc: "Open Databases & Connections and click 'Connect' on any DB (0-31) to copy ready-made snippets for Python requests, cURL, Node fetch, WebSocket pipes, and atomic Pipelines.",
            navAction: { id: "open-dbs", label: "Open Databases & Snippets" },
            expected: "All 6 language tabs are pre-filled with your active node's exact endpoints.",
            verify: "Run 'node node_modules/redrelay-sdk/benchmark.js' to measure real E2E latency."
          }
        ],
        troubles: [
          { q: "PC daemon says 'Local Redis backend missing'?", a: "Start Docker Desktop (RedRelay auto-launches redis:7-alpine), OR install Redis via Winget (Windows), Homebrew (macOS), or apt (WSL2/Linux), then run 'redrelay start'." },
          { q: "Can I use RedRelay behind college/office Wi-Fi firewall?", a: "Yes! Both the node agent and SDK only use standard outbound HTTPS/WSS on port 443 — zero inbound ports or static IP needed." },
          { q: "How do I back up my local Redis safely?", a: "Run 'redrelay backup create' in terminal or click Backups in the sidebar to create AES-256-GCM encrypted, SHA-256 verified RDB snapshots." }
        ]
      }
    };
  }

  function renderTimelineStep(plat, step, idx, progressMap) {
    const done = Boolean(progressMap[stepKey(plat, idx)]);
    const numLabel = String(idx + 1).padStart(2, "0");

    const cmdHtml = step.cmd
      ? ('<div class="rr-cmd-shell">' +
          '<div class="rr-cmd-shell-head">' +
            '<span class="flex items-center gap-6"><span class="rr-mockup-dots"><span></span><span></span><span></span></span><span>' + window.esc(step.shell || "COMMAND") + "</span></span>" +
            '<button type="button" class="btn btn-cyan btn-xs" data-action="copy-raw" data-val="' + window.esc(step.cmd) + '">Copy</button>' +
          "</div>" +
          '<div class="rr-cmd-shell-body">' + window.esc(step.cmd) + "</div>" +
        "</div>")
      : "";

    const actionHtml = step.navAction
      ? ('<div><button type="button" class="btn btn-sm" data-guide-act="' + window.esc(step.navAction.id) + '">' + window.esc(step.navAction.label) + " →</button></div>")
      : "";

    const footItems = [];
    if (step.expected) {
      footItems.push('<div class="rr-expected-box"><strong>What You Should See</strong>' + window.esc(step.expected) + "</div>");
    }
    if (step.verify) {
      footItems.push('<div class="rr-verify-box"><strong>Quick Verify</strong>' + window.esc(step.verify) + "</div>");
    }
    const footHtml = footItems.length
      ? ('<div class="rr-tl-foot' + (footItems.length === 1 ? " single" : "") + '">' + footItems.join("") + "</div>")
      : "";

    return '<div class="rr-tl-item' + (done ? " is-done" : "") + '">' +
      '<div class="rr-tl-rail">' +
        '<div class="rr-tl-dot">' + (done ? ICONS.check : numLabel) + "</div>" +
        '<div class="rr-tl-line"></div>' +
      "</div>" +
      '<div class="rr-tl-card">' +
        '<div class="rr-tl-head">' +
          '<div class="flex items-center gap-8 wrap">' +
            '<span class="badge ' + (step.tagCls || "b-cyan") + '">STEP ' + numLabel + (step.tag ? (" · " + window.esc(step.tag)) : "") + "</span>" +
            '<div class="rr-tl-title">' + window.esc(step.title) + "</div>" +
          "</div>" +
          '<button type="button" class="btn ' + (done ? "btn-success" : "btn-ghost") + ' btn-xs" data-guide-done="' + window.esc(stepKey(plat, idx)) + '">' + (done ? "✓ Completed" : "Mark Done") + "</button>" +
        "</div>" +
        '<div class="rr-tl-desc">' + window.esc(step.desc) + "</div>" +
        cmdHtml +
        actionHtml +
        footHtml +
      "</div>" +
    "</div>";
  }

  function renderSetupGuidesTab(forcePlatform) {
    if (forcePlatform) activeGuide = forcePlatform;
    const container = document.getElementById("tab-guide");
    if (!container) return;

    const hubOrigin = location.origin || "https://redrelay.onrender.com";
    const guides = buildGuidesData();
    const g = guides[activeGuide] || guides.termux;
    const prog = loadProgress();
    const totalSteps = g.steps.length;
    const doneSteps = g.steps.filter((_, i) => Boolean(prog[stepKey(activeGuide, i)])).length;
    const pct = totalSteps ? Math.round((doneSteps / totalSteps) * 100) : 0;

    const tabsHtml = [
      { id: "termux", title: "Android Termux", sub: "24x7 Phone Node", pill: "FREE 24x7", time: "~3m" },
      { id: "render", title: "Render Cloud", sub: "5m Keep-Alive Node", pill: "CLOUD", time: "~2m" },
      { id: "github", title: "GitHub Actions", sub: "Blue-Green & Backup", pill: "FAILOVER", time: "~4m" },
      { id: "pc", title: "PC + App SDK", sub: "Win/Mac/Linux & .env", pill: "SDK", time: "~2m" }
    ].map((t) =>
      '<button type="button" class="rr-guide-tab' + (t.id === activeGuide ? " active" : "") + '" data-guide-plat="' + t.id + '" aria-pressed="' + (t.id === activeGuide ? "true" : "false") + '">' +
        '<span class="rr-guide-tab-ic">' + (ICONS[t.id] || ICONS.termux) + "</span>" +
        '<div style="min-width:0;flex:1;">' +
          '<div class="rr-guide-tab-title">' + window.esc(t.title) + "</div>" +
          '<div class="rr-guide-tab-sub">' + window.esc(t.sub) + "</div>" +
          '<div class="rr-guide-tab-meta"><span class="badge b-cyan">' + t.pill + '</span><span class="mono muted text-xs">' + t.time + "</span></div>" +
        "</div>" +
      "</button>"
    ).join("");

    const warnHtml = g.warning
      ? ('<div class="v5-gh-warn"><strong>Safety &amp; Policy Notice:</strong> ' + window.esc(g.warning) + "</div>")
      : "";

    const faqHtml = (g.troubles || []).map((tr, i) =>
      '<div class="rr-faq-item' + (i === 0 ? " open" : "") + '">' +
        '<button type="button" class="rr-faq-q" data-guide-faq="1"><span>' + window.esc(tr.q) + "</span>" + ICONS.chev + "</button>" +
        '<div class="rr-faq-a">' + window.esc(tr.a) + "</div>" +
      "</div>"
    ).join("");

    container.innerHTML =
      '<div class="rr-guide-tabs" role="tablist" aria-label="Platform Setup Guides">' + tabsHtml + "</div>" +
      '<div class="rr-tut-hero rr-guide-hero">' +
        '<div class="rr-tut-hero-grid">' +
          "<div>" +
            '<div class="flex items-center gap-8 wrap">' +
              '<span class="badge b-brand">' + window.esc(g.badge) + "</span>" +
              '<span class="badge b-cyan">' + window.esc(g.time) + "</span>" +
              '<span class="badge b-green">ZERO OPEN PORTS</span>' +
            "</div>" +
            "<h3>" + window.esc(g.title) + "</h3>" +
            "<p>" + window.esc(g.summary) + "</p>" +
            '<div class="flex gap-8 wrap mt-12">' +
              '<button type="button" class="btn btn-sm" data-guide-act="open-link">+ Link Device Modal</button>' +
              '<button type="button" class="btn btn-cyan btn-sm" data-guide-act="open-tokens">Generate REDRELAY_URI</button>' +
              '<button type="button" class="btn btn-ghost btn-sm" data-guide-act="open-cli">Test in Web CLI</button>' +
            "</div>" +
          "</div>" +
          '<div class="rr-tut-progress-box">' +
            '<div class="rr-tut-progress-top">' +
              '<div><div class="text-xs muted" style="text-transform:uppercase;letter-spacing:0.07em;font-weight:700;">Checklist Progress</div><div class="mono" style="font-size:12.5px;margin-top:2px;">' + doneSteps + " of " + totalSteps + " steps completed</div></div>" +
              '<div class="rr-tut-progress-pct">' + pct + "%</div>" +
            "</div>" +
            '<div class="bar-bg" style="margin-top:6px;"><div class="bar-fill" style="width:' + pct + '%"></div></div>' +
            (doneSteps > 0 ? '<div class="mt-8"><button type="button" class="btn btn-ghost btn-xs" data-guide-reset="' + activeGuide + '">Reset Checklist</button></div>' : '<div class="muted text-xs mt-8">Click "Mark Done" on each step as you go.</div>') +
          "</div>" +
        "</div>" +
      "</div>" +
      warnHtml +
      '<div class="section-label">Visual Architecture · How Traffic Flows</div>' +
      renderFlowStrip(g.flow) +
      '<div class="section-label">Visual Preview · What You Need &amp; What You Will See</div>' +
      buildShowcase(activeGuide, hubOrigin) +
      '<div class="section-label">Step-by-Step Interactive Walkthrough</div>' +
      '<div class="rr-timeline">' + g.steps.map((st, idx) => renderTimelineStep(activeGuide, st, idx, prog)).join("") + "</div>" +
      '<div class="card">' +
        '<div class="card-title"><span>Stuck Somewhere? Instant Troubleshooting</span><span class="badge b-purple">QUICK FIXES</span></div>' +
        '<div class="rr-faq-list">' + faqHtml + "</div>" +
      "</div>";
  }

  window.renderSetupGuidesTab = renderSetupGuidesTab;

  document.addEventListener("click", (e) => {
    const platBtn = e.target.closest("[data-guide-plat]");
    if (platBtn) {
      renderSetupGuidesTab(platBtn.getAttribute("data-guide-plat"));
      return;
    }
    const osBtn = e.target.closest("[data-guide-os]");
    if (osBtn) {
      activePcOs = osBtn.getAttribute("data-guide-os") || "windows";
      renderSetupGuidesTab("pc");
      return;
    }
    const doneBtn = e.target.closest("[data-guide-done]");
    if (doneBtn) {
      const k = doneBtn.getAttribute("data-guide-done");
      const prog = loadProgress();
      prog[k] = !prog[k];
      saveProgress(prog);
      renderSetupGuidesTab(activeGuide);
      return;
    }
    const resetBtn = e.target.closest("[data-guide-reset]");
    if (resetBtn) {
      const plat = resetBtn.getAttribute("data-guide-reset");
      const prog = loadProgress();
      Object.keys(prog).forEach((k) => { if (k.startsWith(plat + ":")) delete prog[k]; });
      saveProgress(prog);
      renderSetupGuidesTab(activeGuide);
      return;
    }
    const faqBtn = e.target.closest("[data-guide-faq]");
    if (faqBtn) {
      const item = faqBtn.closest(".rr-faq-item");
      if (item) item.classList.toggle("open");
      return;
    }
    const openGuideBtn = e.target.closest('[data-action="open-guide-tab"]');
    if (openGuideBtn) {
      const targetPlat = openGuideBtn.getAttribute("data-guide") || "termux";
      activeGuide = targetPlat;
      if (typeof window.switchTab === "function") window.switchTab("guide");
      renderSetupGuidesTab(targetPlat);
      return;
    }
    const actBtn = e.target.closest("[data-guide-act]");
    if (!actBtn) return;
    const act = actBtn.getAttribute("data-guide-act");
    if (act === "open-link" && typeof window.openModal === "function") {
      window.openModal("linkGuideModal");
    } else if (act === "open-link-render" && typeof window.openModal === "function") {
      window.openModal("linkGuideModal");
      const rTab = document.querySelector('#v5LinkTabs [data-linktab="render"]');
      if (rTab) rTab.click();
    } else if (act === "open-tokens" && typeof window.switchTab === "function") {
      window.switchTab("dbs");
      const tc = document.getElementById("tokensDirectoryCard");
      if (tc) setTimeout(() => tc.scrollIntoView({ behavior: "smooth", block: "center" }), 120);
    } else if (act === "open-dbs" && typeof window.switchTab === "function") {
      window.switchTab("dbs");
    } else if (act === "open-cli" && typeof window.switchTab === "function") {
      window.switchTab("cli");
    } else if (act === "open-devices" && typeof window.switchTab === "function") {
      window.switchTab("devices");
    } else if (act === "open-github" && typeof window.switchTab === "function") {
      window.switchTab("github");
    }
  });
})();


