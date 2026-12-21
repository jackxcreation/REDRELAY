(function () {
  "use strict";

  const RECIPES = {
    pubsub: {
      title: "Real-Time Pub/Sub Chat & Notifications (Node SDK)",
      code: [
        'const { RedRelayIORedis } = require("redrelay-sdk");',
        'const sub = new RedRelayIORedis(); // reads process.env.REDRELAY_URI',
        'const pub = new RedRelayIORedis();',
        '',
        'sub.on("message", (channel, msg) => console.log("[LIVE]", channel, msg));',
        'sub.on("pmessage", (pat, ch, msg) => console.log("[PATTERN]", pat, ch, msg));',
        '',
        'await sub.subscribe("chat:general");',
        'await sub.psubscribe("orders:*");',
        'await pub.publish("chat:general", JSON.stringify({ user: "jack", text: "Hello live!" }));'
      ].join("\n")
    },
    ratelimit: {
      title: "Express API Rate Limiter (Atomic MULTI/EXEC)",
      code: [
        'const { RedRelayIORedis } = require("redrelay-sdk");',
        'const redis = new RedRelayIORedis();',
        '',
        'async function rateLimit(req, res, next) {',
        '  const key = "rl:" + req.ip;',
        '  const [[, count]] = await redis.multi().incr(key).expire(key, 60).exec();',
        '  if (Number(count) > 100) return res.status(429).json({ error: "Too many requests" });',
        '  next();',
        '}'
      ].join("\n")
    },
    python: {
      title: "Python FastAPI / Bot Client (Zero-Dependency redrelay-py)",
      code: [
        '# pip install ./redrelay-py',
        'from redrelay_py import RedRelay',
        '',
        'r = RedRelay()  # Automatically reads REDRELAY_URI',
        'r.set("bot:session:101", "active", ex=1800)',
        'print(r.get("bot:session:101"))',
        'r.publish("bot:events", "order_paid")'
      ].join("\n")
    },
    edge: {
      title: "Cloudflare Workers / Vercel Edge (Zero-Dep Fetch Client)",
      code: [
        'import { RedRelayEdgeClient } from "redrelay-sdk";',
        '',
        'export default {',
        '  async fetch(req, env) {',
        '    const redis = new RedRelayEdgeClient(env.REDRELAY_URI);',
        '    const hits = await redis.incr("edge:hits");',
        '    return Response.json({ ok: true, hits });',
        '  }',
        '};'
      ].join("\n")
    }
  };

  function openRecipesModal() {
    const old = document.getElementById("rrRecipesModal");
    if (old) old.remove();
    let cur = "pubsub";
    const m = document.createElement("div");
    m.id = "rrRecipesModal"; m.className = "modal-bg"; m.style.zIndex = "245";
    m.setAttribute("role", "dialog"); m.setAttribute("aria-modal", "true");
    m.innerHTML =
      '<div class="modal modal-lg" style="max-width:660px;">' +
        '<div class="modal-head"><h3 style="margin:0;">Production Starter Recipes (Pub/Sub · Python · Edge)</h3><button type="button" class="btn btn-ghost btn-sm" id="rrRcX">X</button></div>' +
        '<div class="chips mb-12" id="rrRcTabs">' +
          '<button type="button" class="chip active" data-rc="pubsub">Real-Time Pub/Sub</button>' +
          '<button type="button" class="chip" data-rc="ratelimit">Express Rate Limit</button>' +
          '<button type="button" class="chip" data-rc="python">Python (redrelay-py)</button>' +
          '<button type="button" class="chip" data-rc="edge">Cloudflare / Edge</button>' +
        '</div>' +
        '<div id="rrRcTitle" class="muted mb-8" style="font-size:12.5px;font-weight:700;"></div>' +
        '<div class="code-box mb-12" id="rrRcCode" style="min-height:190px;white-space:pre;overflow-x:auto;"></div>' +
        '<div class="flex justify-end gap-8"><button type="button" class="btn btn-ghost btn-sm" id="rrRcClose">Close</button><button type="button" class="btn btn-cyan btn-sm" id="rrRcCopy">Copy Recipe</button></div>' +
      '</div>';
    document.body.appendChild(m);
    const render = () => {
      const item = RECIPES[cur];
      m.querySelector("#rrRcTitle").textContent = item.title;
      m.querySelector("#rrRcCode").textContent = item.code;
      m.querySelectorAll("[data-rc]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-rc") === cur));
    };
    const close = () => m.remove();
    m.addEventListener("click", (e) => {
      if (e.target === m) close();
      const tb = e.target.closest("[data-rc]");
      if (tb) { cur = tb.getAttribute("data-rc"); render(); }
    });
    m.querySelector("#rrRcX").addEventListener("click", close);
    m.querySelector("#rrRcClose").addEventListener("click", close);
    m.querySelector("#rrRcCopy").addEventListener("click", () => {
      if (typeof window.copyText === "function") window.copyText(RECIPES[cur].code);
    });
    render();
  }

  function injectRecipeButton() {
    const tokCard = document.getElementById("tokensDirectoryCard");
    if (tokCard && !document.getElementById("rrOpenRecipesBtn")) {
      const titleBar = tokCard.querySelector(".card-title");
      if (titleBar) {
        const b = document.createElement("button");
        b.type = "button"; b.id = "rrOpenRecipesBtn"; b.className = "btn btn-ghost btn-xs";
        b.textContent = "Starter Recipes (Pub/Sub · Python · Edge)";
        b.addEventListener("click", openRecipesModal);
        titleBar.appendChild(b);
      }
    }
  }

  window.openRecipesModal = openRecipesModal;
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => { injectRecipeButton(); setTimeout(injectRecipeButton, 1000); });
  else { injectRecipeButton(); setTimeout(injectRecipeButton, 1000); }
})();
