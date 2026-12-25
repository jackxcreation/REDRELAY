"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { parsePositiveIntEnv, MAX_WS_PER_TOKEN } = require("../src/relay");
const { User, GithubWorkflowRun } = require("../src/models");
const { encryptSecret } = require("../src/utils/crypto");
const { reconcileGithubWorkflowRunsOnce, _getRateLimitMapForTest } = require("../src/github-orchestrator");

test("v112 P2: parsePositiveIntEnv rejects non-numeric/zero/negative/float values and defaults only when unset", () => {
  assert.equal(Number.isSafeInteger(MAX_WS_PER_TOKEN) && MAX_WS_PER_TOKEN >= 1, true);
  assert.equal(parsePositiveIntEnv("MAX_WS_PER_TOKEN", 20, 1, 10000, {}), 20);
  assert.equal(parsePositiveIntEnv("MAX_WS_PER_TOKEN", 20, 1, 10000, { MAX_WS_PER_TOKEN: "   " }), 20);
  assert.equal(parsePositiveIntEnv("MAX_WS_PER_TOKEN", 20, 1, 10000, { MAX_WS_PER_TOKEN: "35" }), 35);
  for (const bad of ["abc", "NaN", "0", "-5", "2.5", "20ms", "999999"]) {
    assert.throws(
      () => parsePositiveIntEnv("MAX_WS_PER_TOKEN", 20, 1, 10000, { MAX_WS_PER_TOKEN: bad }),
      /Invalid MAX_WS_PER_TOKEN/,
      "Expected throw for MAX_WS_PER_TOKEN=" + bad
    );
  }
});

test("v112 P2: GitHub reconciler paginates >20 active runs with stable cursor and stops direct lookups on 429", async () => {
  const origUserFind = User.find;
  const origRunFind = GithubWorkflowRun.find;
  const origRunUpdate = GithubWorkflowRun.updateOne;
  const origFetch = global.fetch;

  const baseTime = Date.now() - 60000;
  const all25Runs = Array.from({ length: 25 }, (_, i) => ({
    _id: "run_" + String(i + 1).padStart(3, "0"),
    ownerId: "u_v112_pag",
    githubRunId: String(90001 + i),
    status: "running",
    updatedAt: new Date(baseTime + i * 1000),
    startedAt: new Date(baseTime + i * 1000)
  }));

  const updatedIds = new Set();
  const pageQueries = [];
  try {
    _getRateLimitMapForTest().delete("u_v112_pag");
    User.find = () => ({
      select: () => ({
        lean: async () => [{
          _id: "u_v112_pag",
          githubIntegration: {
            connected: true,
            username: "octo",
            repoOwner: "octo",
            repoName: "rr-runner",
            tokenEnc: encryptSecret("ghp_v112_pag_token", "github-token")
          }
        }]
      })
    });

    GithubWorkflowRun.find = (q) => {
      pageQueries.push(q);
      let rows = all25Runs.slice();
      if (q && Array.isArray(q.$or)) {
        const gtUpdated = q.$or[0].updatedAt.$gt;
        const eqUpdated = q.$or[1].updatedAt;
        const gtId = q.$or[1]._id.$gt;
        rows = rows.filter((r) => r.updatedAt > gtUpdated || (r.updatedAt.getTime() === eqUpdated.getTime() && r._id > gtId));
      }
      return {
        sort: () => ({
          limit: (n) => ({
            lean: async () => rows.slice(0, n)
          })
        })
      };
    };

    GithubWorkflowRun.updateOne = async (filter) => {
      updatedIds.add(filter._id);
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
    };

    // Case A: All 25 runs completed in GitHub list -> paginated across 2 batches (20 + 5)
    global.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Map(),
      json: async () => ({
        workflow_runs: all25Runs.map((r) => ({ id: Number(r.githubRunId), status: "completed", conclusion: "success", html_url: "https://github.com/octo/rr-runner/actions/runs/" + r.githubRunId }))
      })
    });

    await reconcileGithubWorkflowRunsOnce();
    assert.equal(pageQueries.length, 2, "Expected 2 paginated queries (20 + 5), got " + pageQueries.length);
    assert.equal(updatedIds.size, 25, "All 25 active runs must be reconciled in one pass, got " + updatedIds.size);

    // Case B: Direct run lookup hits 429 on first missing run -> MUST stop direct lookups for remaining 24 runs
    _getRateLimitMapForTest().delete("u_v112_pag");
    let directCalls = 0;
    global.fetch = async (url) => {
      if (String(url).includes("/actions/runs?per_page=")) {
        return { ok: true, status: 200, headers: new Map(), json: async () => ({ workflow_runs: [] }) };
      }
      directCalls++;
      return {
        ok: false,
        status: 429,
        headers: new Map([["retry-after", "60"]]),
        json: async () => ({ message: "API rate limit exceeded" })
      };
    };

    await reconcileGithubWorkflowRunsOnce();
    assert.equal(directCalls, 1, "Must stop direct run lookups immediately after 429 backoff; made " + directCalls + " calls");
  } finally {
    User.find = origUserFind;
    GithubWorkflowRun.find = origRunFind;
    GithubWorkflowRun.updateOne = origRunUpdate;
    global.fetch = origFetch;
    _getRateLimitMapForTest().delete("u_v112_pag");
  }
});

test("v112 P3: scripts/prelaunch-smoke.mjs strictly validates GET /health ok===true and status==='healthy'", () => {
  const smokeSrc = fs.readFileSync(path.join(__dirname, "..", "..", "scripts", "prelaunch-smoke.mjs"), "utf8");
  assert.ok(smokeSrc.includes("function isHealthOk(json)"), "prelaunch-smoke.mjs must define isHealthOk");
  assert.ok(smokeSrc.includes('json.ok === true && json.status === "healthy"'), "isHealthOk must require ok===true && status==='healthy'");
});
