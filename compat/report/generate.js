"use strict";
/**
 * Compatibility matrix generator.
 * Reads every *.json report in compat/results/ and writes:
 *   compat/report/COMPATIBILITY.md
 *   compat/report/compatibility.html
 * Report file names decide the column: redis7, redis8, sdk-node,
 * sdk-edge, sdk-python, differential, redis-baseline.
 *
 * Usage: node compat/report/generate.js [--results compat/results]
 */
const fs = require("fs");
const path = require("path");
const { commands } = require("../corpus/commands");

const COLUMNS = [
  ["redis7", "Redis 7"], ["redis8", "Redis 8"], ["differential", "Differential"],
  ["sdk-node", "Node SDK"], ["sdk-edge", "Edge SDK"], ["sdk-python", "Python SDK"],
];
const MARK = { pass: "✅", fail: "❌", blocked: "⛔ blocked", skip: "—" };

function loadReports(dir) {
  const reports = {};
  if (!fs.existsSync(dir)) return reports;
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    try {
      reports[path.basename(file, ".json")] =
        JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    } catch (e) { console.log("skip unreadable report " + file + ": " + e.message); }
  }
  return reports;
}

function statusOf(report, command) {
  if (!report) return null;
  const row = (report.results || []).find((r) => r.command === command);
  return row ? row.status : null;
}

function overall(entry, reports) {
  if (entry.expected === "blocked") return "not supported (by design)";
  if (entry.expected === "special") return "transport-specific";
  const statuses = COLUMNS.map(([key]) => statusOf(reports[key], entry.command))
    .filter(Boolean);
  if (!statuses.length) return "not run yet";
  if (statuses.includes("fail")) return "❌ failing";
  return "✅ compatible";
}

function main() {
  const i = process.argv.indexOf("--results");
  const dir = i !== -1 ? process.argv[i + 1]
    : path.join(__dirname, "..", "results");
  const reports = loadReports(dir);
  const active = COLUMNS.filter(([key]) => reports[key]);
  const cols = active.length ? active : COLUMNS.slice(0, 2);
  const date = new Date().toISOString().slice(0, 10);

  const lines = [
    "# RedRelay Compatibility Matrix",
    "",
    "Generated " + date + " by `compat/report/generate.js` — do not edit by hand.",
    "✅ pass · ❌ fail · ⛔ blocked by gate (honest not-supported) · — skip/no data",
    "",
  ];
  for (const [key, title] of cols) {
    const s = reports[key] && reports[key].summary;
    if (s) lines.push("- **" + title + "**: pass " + s.pass + ", fail " + s.fail
      + ", blocked " + s.blocked + ", skip " + s.skip);
  }
  lines.push("");
  lines.push("| Command | Category | " + cols.map((c) => c[1]).join(" | ") + " | Status |");
  lines.push("|---|---|" + cols.map(() => "---").join("|") + "|---|");
  for (const entry of commands) {
    const cells = cols.map(([key]) => {
      const st = statusOf(reports[key], entry.command);
      return st ? MARK[st] : "—";
    });
    lines.push("| `" + entry.command + "` | " + entry.category + " | "
      + cells.join(" | ") + " | " + overall(entry, reports) + " |");
  }
  lines.push("");
  const md = lines.join("\n");
  fs.writeFileSync(path.join(__dirname, "COMPATIBILITY.md"), md, "utf8");

  const rows = commands.map((entry) => {
    const cells = cols.map(([key]) => {
      const st = statusOf(reports[key], entry.command);
      return "<td>" + (st ? MARK[st] : "—") + "</td>";
    }).join("");
    return "<tr><td><code>" + entry.command + "</code></td><td>" + entry.category
      + "</td>" + cells + "<td>" + overall(entry, reports) + "</td></tr>";
  }).join("\n");
  const html = "<!DOCTYPE html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">"
    + "<title>RedRelay Compatibility Matrix</title>"
    + "<style>body{font-family:system-ui,sans-serif;margin:2rem;background:#0b0b0f;color:#eee}"
    + "table{border-collapse:collapse}td,th{border:1px solid #333;padding:4px 10px}"
    + "code{color:#f87171}</style></head><body>"
    + "<h1>RedRelay Compatibility Matrix</h1><p>Generated " + date + "</p>"
    + "<table><tr><th>Command</th><th>Category</th>"
    + cols.map((c) => "<th>" + c[1] + "</th>").join("")
    + "<th>Status</th></tr>\n" + rows + "\n</table></body></html>\n";
  fs.writeFileSync(path.join(__dirname, "compatibility.html"), html, "utf8");
  console.log("matrix written: COMPATIBILITY.md + compatibility.html ("
    + commands.length + " commands, columns: "
    + cols.map((c) => c[1]).join(", ") + ")");
}

main();
