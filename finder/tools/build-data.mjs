// Builds the data files for doron-tools.com/finder from local clones of the three source tools.
// The source sites are only read, never changed.
//
// Usage:
//   node finder/tools/build-data.mjs <Fund-master-doron dir> <US-ETF dir> <Gemel-Pro dir>
//
// Writes finder/data/funds.js, finder/data/etf.js and finder/data/gemel.js.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const [fundDir, etfDir, gemelDir] = process.argv.slice(2);
if (!gemelDir) {
  console.error("usage: node finder/tools/build-data.mjs <Fund-master-doron> <US-ETF> <Gemel-Pro>");
  process.exit(1);
}
const require = createRequire(import.meta.url);
const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "data");
fs.mkdirSync(outDir, { recursive: true });

// Reads a `const NAME=<literal>` value out of an HTML/JS file without running the page.
function grabLiteral(file, name) {
  const s = fs.readFileSync(file, "utf8");
  const key = "const " + name + "=";
  const i = s.indexOf(key);
  if (i < 0) throw new Error(name + " not found in " + file);
  let depth = 0, str = null, k = i + key.length;
  for (; k < s.length; k++) {
    const c = s[k];
    if (str) { if (c === "\\") { k++; continue; } if (c === str) str = null; continue; }
    if (c === '"' || c === "'" || c === "`") { str = c; continue; }
    if (c === "[" || c === "{") depth++;
    if (c === "]" || c === "}") { depth--; if (depth === 0) break; }
  }
  return vm.runInNewContext("(" + s.slice(i + key.length, k + 1) + ")");
}
// Reads the source of `function NAME(...) {...}` out of an HTML/JS file.
// Regex literals can hold quotes and braces, so the end is found by trying each closing
// brace until the slice parses as JavaScript.
function grabFunction(file, name) {
  const s = fs.readFileSync(file, "utf8");
  const i = s.indexOf("function " + name + "(");
  if (i < 0) throw new Error("function " + name + " not found in " + file);
  for (let k = s.indexOf("}", i); k !== -1; k = s.indexOf("}", k + 1)) {
    const src = s.slice(i, k + 1);
    try { new vm.Script(src); return src; } catch (e) { /* not the end yet */ }
  }
  throw new Error("could not read function " + name);
}
const num = v => (typeof v === "number" && isFinite(v) ? Math.round(v * 100) / 100 : null);
const clean = s => String(s || "").replace(/\s+/g, " ").trim();

function write(name, meta, cols, rows) {
  const body = "window.FINDER_DATA=window.FINDER_DATA||{};window.FINDER_DATA[" + JSON.stringify(name) + "]=" +
    JSON.stringify({ meta, cols, rows }) + ";\n";
  fs.writeFileSync(path.join(outDir, name + ".js"), body);
  console.log(name, rows.length, "rows,", Math.round(body.length / 1024) + "KB");
}

// 1. Israeli mutual funds (MAYA). A fund without its own MAYA yield has no return data.
{
  const catalog = require(path.resolve(fundDir, "maya-catalog-data.js"));
  const perf = require(path.resolve(fundDir, "maya-performance-data.js"));
  const cols = ["id", "name", "manager", "major", "main", "type", "fee", "trusteeFee", "shares", "fx", "assets", "ytd", "y1", "std", "asOf", "alias"];
  const rows = [];
  for (const f of catalog.funds) {
    const p = perf.funds[f.number] || {};
    if (p.deleted) continue;
    const snap = p.sourceSnapshot || {};
    const meta = p.metadata || snap.metadata || {};
    const cls = p.classification || meta.classification || {};
    const exp = meta.exposureProfile || {};
    const ok = p.status === "available";
    const y = ok ? (snap.yields || {}) : {};
    const alias = [...new Set([...(f.aliases || []), ...(f.searchTerms || [])].map(clean).filter(Boolean))]
      .filter(a => a !== f.name).join(" ");
    rows.push([
      f.number, clean(f.name), clean(f.manager || meta.managerName), clean(cls.major), clean(cls.main),
      clean(meta.fundType || f.type), num(f.fee ?? meta.managementFee), num(f.trusteeFee ?? meta.trusteeFee),
      clean(exp.sharesDesc), clean(exp.fxDesc), num(snap.assetValueNISMillions),
      ok ? num(y.yearYield) : null, ok ? num(y.last12MonthYield) : null, ok ? num(y.standardDeviation) : null,
      ok ? (p.asOf || y.dueDate || "") : "", alias
    ]);
  }
  write("funds", { source: "מאיה, הבורסה לניירות ערך", updated: catalog.generatedAt }, cols, rows);
}

// 2. US ETFs (frozen snapshot used by the US ETF atlas).
{
  const atlas = path.resolve(etfDir, "US_ETF_Market_Atlas.html");
  const raw = grabLiteral(atlas, "RAW");
  const labels = grabLiteral(atlas, "labels");
  const cols = ["id", "name", "issuer", "cat", "fee", "aum", "ytd", "y1", "y3", "dy"];
  const rows = raw.map(e => [
    e.Symbol, clean(e.Name), clean(e.Issuer), labels[e.Category] || e.Category || "",
    num(e.ExpenseRatioPct), e.AUM_USD || null, num(e.YTDPct), num(e.Return1YPct), num(e.Return3YAnnPct), num(e.YieldTTMPct)
  ]);
  // The atlas records its own refresh date as dd.mm.yyyy in SOURCE.refreshed.
  const src = grabLiteral(atlas, "SOURCE");
  const m = String(src.refreshed || "").match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (!m) throw new Error("ETF refresh date not found in the atlas (SOURCE.refreshed)");
  const updated = m[3] + "-" + m[2].padStart(2, "0") + "-" + m[1].padStart(2, "0");
  write("etf", { source: "ETF Explorer", updated }, cols, rows);
}

// 3. Provident, study and pension tracks (Gemel Pro: gemelnet, pensianet).
{
  const gemelFile = path.resolve(gemelDir, "index.html");
  const data = grabLiteral(gemelFile, "DATA");
  // Track type ("סוג מסלול") uses Gemel Pro's own classification, so both sites agree.
  const ctx = vm.createContext({ TRACK_ALIASES: grabLiteral(gemelFile, "TRACK_ALIASES") });
  vm.runInContext(["productType", "canonicalTrack", "rawTrackType", "trackType"]
    .map(n => grabFunction(gemelFile, n)).join("\n"), ctx);
  const trackType = g => ctx.trackType(g);
  const productOf = g => {
    if (g.kind === "pension") return g.category === "קרנות חדשות" ? "פנסיה חדשה" : "פנסיה כללית";
    if (g.category === "קרנות השתלמות") return "קרן השתלמות";
    if (/לילד/.test(g.category)) return "חיסכון לכל ילד";
    if (g.category === "קופת גמל להשקעה") return "גמל להשקעה";
    return "קופת גמל";
  };
  const cols = ["id", "name", "company", "product", "track", "open", "fee", "depositFee", "assets", "ytd", "y1", "y3", "last"];
  // Only tracks that reported in the latest month are kept, so stale returns never mix with current ones.
  const latest = data.reduce((a, g) => (g.last > a ? g.last : a), "");
  const current = data.filter(g => g.last === latest);
  const rows = current.map(g => [
    g.code, clean(g.name), clean(g.company), productOf(g), clean(trackType(g)),
    g.population === "כלל האוכלוסיה" || g.population === "" ? 1 : 0,
    num(g.fee), num(g.depositFee), num(g.assets), num(g.ytd), num(g.y1), num(g.tr3), g.last || ""
  ]);
  console.log("gemel: hid", data.length - current.length, "tracks that did not report for", latest);
  write("gemel", { source: "גמל נט ופנסיה נט, רשות שוק ההון", updated: latest }, cols, rows);
}
