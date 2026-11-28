/**
 * Every option leg in the multi seed against its own cells in the eight FY Main Masters.
 *
 * Reads the raw Main Master File cells (no parser), rebuilds which rows belong to which
 * product from the collate report (product source file, re-keyed blocks, dropped drafts and
 * duplicate listings), and compares each seed leg with its row: Option Type, Strike, Spreads,
 * Buy / Sell, Option Expiry, Required Quantity and Product Price.
 *
 * A difference fails the check unless it is one of the parser's long-standing rules, which
 * are counted and printed, never hidden:
 * - the sign of Required Quantity follows the Buy / Sell text (Sell negative);
 * - a blank Option Type / Strike / Spreads / Buy or Sell cell takes the cell above it in the
 *   same product block;
 * - Option Expiry Date is the New Primary Observation Average date (one date for one date per
 *   product, scripts/sync-observation-expiries.ts);
 * - an exact clone of a row already kept is dropped.
 * Run: npx tsx scripts/verify-master-legs.ts [seed.json]
 */
import fs from "node:fs";
import path from "node:path";

import * as XLSX from "xlsx";

import type { OptionLeg, ProductMaster } from "../lib/types";
import { MAIN_MASTER_FILES } from "./main-master-files";

type Cell = string | number | Date | null;

type RowRange = { file: string; firstRow: number; lastRow: number };

type CollateReport = {
  productSources: Record<string, string>;
  codesRekeyed: Array<RowRange & { to: string }>;
  listingsDropped: RowRange[];
  blankCodeBlocksDropped: RowRange[];
};

const root = process.cwd();
const seedPath = path.resolve(root, process.argv[2] ?? "lib/data/multi-products-seed.json");
const reportPath = [
  path.join(root, "audit-logs/primary-reconciliation/collate-report.json"),
  path.join(root, "docs/logs/primary-reconciliation-collate-report.json"),
].find((p) => fs.existsSync(p) && "productSources" in JSON.parse(fs.readFileSync(p, "utf8")));

const COLUMNS = {
  name: ["Product Name", "Product"],
  code: ["Product Code"],
  optionType: ["Option Type", "Req. Options", "Options"],
  strike: ["Strike Price", "Req. Strike", "Strike"],
  spreads: ["Number of Spreads", "Spreads", "Req. Spreads"],
  side: ["Original Buy or Sell", "Original Buy Sell", "Buy / Sell", "Buy/Sell"],
  expiry: ["Option Expiry Date", "Option Expiry", "Req. Expiry", "Expiry"],
  qty: ["Required Quantity", "Req. Quantity", "Quantity"],
  price: ["Initial Product Price", "Product Price", "Prd Price"],
} as const;
type Field = keyof typeof COLUMNS;

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
}

const upper = (v: string) => v.trim().toUpperCase();
const blank = (v: Cell) => v == null || (typeof v === "string" && v.trim() === "");

function ymd(v: Cell): string {
  if (v instanceof Date) return new Date(Math.round(v.getTime() / 86_400_000) * 86_400_000).toISOString().slice(0, 10);
  if (typeof v === "number") return new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86_400_000).toISOString().slice(0, 10);
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? "" : new Date(Math.round(d.getTime() / 86_400_000) * 86_400_000).toISOString().slice(0, 10);
}

/** The parser's live Required Quantity: a non-zero number; sign placeholders are not legs. */
function liveQty(v: Cell): number | null {
  if (v == null || v === "" || v instanceof Date) return null;
  if (typeof v === "string") {
    const t = v.trim().replace(/,/g, "");
    if (!t || t.includes("+") && t.includes("-") || ["+", "-"].includes(t)) return null;
    const n = Number(t);
    return Number.isFinite(n) && n !== 0 ? n : null;
  }
  return Number.isFinite(v) && v !== 0 ? v : null;
}

type SourceRow = {
  row: number;
  name: string;
  key: string;
  raw: Record<Field, Cell>;
  /** Value used after the parser's fill-down, and the row it came from. */
  filled: Partial<Record<Field, { value: Cell; from: number; sameBlock: boolean }>>;
};

function readMaster(file: string): SourceRow[] {
  const buf = fs.readFileSync(file);
  const names = XLSX.read(buf, { type: "buffer", bookSheets: true });
  const sheetName =
    names.SheetNames.find((n) => /^main master/i.test(n.trim())) ?? names.SheetNames.find((n) => /master/i.test(n))!;
  const wb = XLSX.read(buf, { type: "buffer", cellDates: true, sheets: [sheetName] });
  const sheet = wb.Sheets[sheetName]!;
  let maxR = 0;
  for (const k of Object.keys(sheet)) if (k[0] !== "!") maxR = Math.max(maxR, XLSX.utils.decode_cell(k).r);
  sheet["!ref"] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: maxR, c: 60 } });
  const grid = XLSX.utils.sheet_to_json<Cell[]>(sheet, { header: 1, defval: null, raw: true });
  const head = grid.findIndex((r, i) => {
    if (i > 40 || !r) return false;
    const cells = r.map((c) => String(c ?? "").trim().toLowerCase());
    return cells.some((c) => c === "product" || c === "product name") && cells.some((c) => c.includes("strike"));
  });
  if (head < 0) throw new Error(`No Main Master header in ${file}`);
  const headers = (grid[head] ?? []).map((h) => String(h ?? "").trim().toLowerCase());
  const col = {} as Record<Field, number>;
  for (const f of Object.keys(COLUMNS) as Field[]) {
    col[f] = -1;
    for (const alias of COLUMNS[f]) {
      const i = headers.indexOf(alias.toLowerCase());
      if (i >= 0) { col[f] = i; break; }
    }
  }
  const rows: SourceRow[] = [];
  for (let r = head + 1; r < grid.length; r += 1) {
    const g = grid[r] ?? [];
    const raw = {} as Record<Field, Cell>;
    for (const f of Object.keys(COLUMNS) as Field[]) raw[f] = col[f] >= 0 ? (g[col[f]] ?? null) : null;
    if (blank(raw.name) && blank(raw.code)) continue;
    rows.push({ row: r + 1, name: String(raw.name ?? "").trim(), key: "", raw, filled: {} });
  }
  return rows;
}

function main() {
  if (!reportPath) throw new Error("collate report with productSources not found (run npm run collate:multi)");
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8")) as CollateReport;
  const seed = JSON.parse(fs.readFileSync(seedPath, "utf8")) as ProductMaster[];
  const counts = {
    legs: 0,
    verbatim: { optionType: 0, strike: 0, spreads: 0, side: 0, qty: 0, price: 0, expiry: 0 },
    qtySignFromSideText: 0,
    filledFromAbove: { optionType: 0, strike: 0, spreads: 0, side: 0 },
    blankSideFromQtySign: 0,
    expiryNewPrimaryDate: 0,
    clonesDropped: 0,
  };
  const hard: string[] = [];
  let hardCount = 0;
  const fail = (msg: string) => {
    hardCount += 1;
    if (hard.length < 40) hard.push(msg);
  };

  const byFile = new Map<string, Map<string, SourceRow[]>>();
  for (const file of MAIN_MASTER_FILES) {
    const started = Date.now();
    const rows = readMaster(file.path);
    // Product Code fill-down, then the parser's rule that one name run keeps its first code.
    let lastCode = "";
    for (const row of rows) {
      const code = String(row.raw.code ?? "").trim();
      if (code) lastCode = code;
      row.key = code || lastCode;
    }
    let runName = "";
    let runCode = "";
    for (const row of rows) {
      if (!row.name || !row.key) continue;
      if (row.name !== runName) { runName = row.name; runCode = row.key; continue; }
      row.key = runCode;
    }
    const originalKey = new Map(rows.map((row) => [row, upper(row.key)]));
    // Fill-down of option cells, scoped to the original product code like the parser.
    for (const f of ["optionType", "strike", "spreads", "side"] as const) {
      let last: { value: Cell; from: number; name: string; key: string } | null = null;
      for (const row of rows) {
        const key = originalKey.get(row)!;
        if (!blank(row.raw[f])) last = { value: row.raw[f], from: row.row, name: row.name, key };
        else if (last && last.key === key) row.filled[f] = { value: last.value, from: last.from, sameBlock: last.name === row.name };
      }
    }
    const inFile = <T extends RowRange>(list: T[]) => list.filter((r) => r.file === file.label);
    const dropped = [...inFile(report.blankCodeBlocksDropped), ...inFile(report.listingsDropped)];
    const rekeyed = inFile(report.codesRekeyed);
    const within = (row: SourceRow, r: RowRange) => row.row >= r.firstRow && row.row <= r.lastRow;
    const groups = new Map<string, SourceRow[]>();
    for (const row of rows) {
      if (dropped.some((r) => within(row, r))) continue;
      const key = upper(rekeyed.find((r) => within(row, r))?.to ?? row.key);
      row.key = key;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    byFile.set(file.label, groups);
    console.log(`read ${file.label}: ${rows.length} rows in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }

  const value = (row: SourceRow, f: Field): Cell => (blank(row.raw[f]) ? (row.filled[f]?.value ?? null) : row.raw[f]);
  for (const product of seed) {
    const key = upper(product.productCode);
    const label = report.productSources[key];
    const rows = label ? byFile.get(label)?.get(key) : undefined;
    if (!rows) { fail(`${product.productName} (${product.productCode}): no source block`); continue; }
    // Rows that become legs, in sheet order, without exact clones (parser rules).
    const legsFromRows: Array<{ row: SourceRow; qty: number }> = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const qty = liveQty(row.raw.qty);
      if (qty == null || blank(value(row, "optionType")) || value(row, "strike") == null || blank(row.raw.expiry)) continue;
      const sideRaw = String(value(row, "side") ?? "").trim().toLowerCase();
      const side = sideRaw.startsWith("s") ? "Sell" : sideRaw.startsWith("b") ? "Buy" : qty < 0 ? "Sell" : "Buy";
      const signed = side === "Sell" ? -Math.abs(qty) : Math.abs(qty);
      const r6 = (n: unknown) => (n == null || n === "" || !Number.isFinite(Number(n)) ? "" : String(Math.round(Number(n) * 1e6) / 1e6));
      const spreadCell = value(row, "spreads");
      const spread = spreadCell == null || !Number.isFinite(Number(spreadCell)) ? 0 : Number(spreadCell);
      const clone = [String(value(row, "optionType")).trim(), side, Number(value(row, "strike")), ymd(row.raw.expiry), r6(spread), r6(signed), r6(row.raw.price)].join("|");
      if (seen.has(clone)) { counts.clonesDropped += 1; continue; }
      seen.add(clone);
      legsFromRows.push({ row, qty });
    }
    if (legsFromRows.length !== product.legs.length) {
      fail(`${product.productName} (${product.productCode}): ${product.legs.length} seed legs, ${legsFromRows.length} master rows in ${label}`);
      continue;
    }
    const expiryMap = new Map<string, string>();
    product.legs.forEach((leg: OptionLeg, i) => {
      const { row, qty } = legsFromRows[i]!;
      const at = `${product.productName} (${product.productCode}) leg ${i + 1} = ${label} row ${row.row}`;
      counts.legs += 1;
      for (const f of ["optionType", "strike", "spreads", "side"] as const) {
        if (!blank(row.raw[f])) continue;
        const fill = row.filled[f];
        if (fill && !fill.sameBlock) fail(`${at}: ${f} blank, filled from row ${fill.from} of another product`);
        else if (fill) counts.filledFromAbove[f] += 1;
      }
      const opt = String(value(row, "optionType") ?? "").trim();
      if (leg.optionType === opt) counts.verbatim.optionType += !blank(row.raw.optionType) ? 1 : 0;
      else fail(`${at}: Option Type ${leg.optionType} vs ${opt}`);
      if (leg.strike === Number(value(row, "strike"))) counts.verbatim.strike += !blank(row.raw.strike) ? 1 : 0;
      else fail(`${at}: Strike ${leg.strike} vs ${String(value(row, "strike"))}`);
      const spreadCell = value(row, "spreads");
      const spread = spreadCell == null || !Number.isFinite(Number(spreadCell)) ? 0 : Number(spreadCell);
      if (leg.spreads === spread) counts.verbatim.spreads += !blank(row.raw.spreads) ? 1 : 0;
      else fail(`${at}: Spreads ${leg.spreads} vs ${String(spreadCell)}`);
      const sideCell = String(value(row, "side") ?? "").trim();
      if (!sideCell) {
        if (leg.originalSide === (qty < 0 ? "Sell" : "Buy")) counts.blankSideFromQtySign += 1;
        else fail(`${at}: blank Buy / Sell but side ${leg.originalSide} against quantity ${qty}`);
      } else if (leg.originalSide.toLowerCase() === sideCell.toLowerCase()) {
        counts.verbatim.side += !blank(row.raw.side) ? 1 : 0;
      } else fail(`${at}: Buy / Sell ${leg.originalSide} vs ${sideCell}`);
      if (leg.reqQuantity === qty) counts.verbatim.qty += 1;
      else if (leg.reqQuantity === -qty && (leg.originalSide === "Sell") === qty > 0) counts.qtySignFromSideText += 1;
      else fail(`${at}: Required Quantity ${leg.reqQuantity} vs ${qty}`);
      const priceCell = row.raw.price;
      const price = blank(priceCell) ? undefined : Number(priceCell);
      if (leg.prdPrice === price || (price != null && Number.isNaN(price) && leg.prdPrice != null && Number.isNaN(leg.prdPrice))) counts.verbatim.price += 1;
      else fail(`${at}: Product Price ${leg.prdPrice} vs ${String(priceCell)}`);
      const was = ymd(row.raw.expiry);
      const now = String(leg.expiry).slice(0, 10);
      if (was === now) counts.verbatim.expiry += 1;
      else {
        const mapped = expiryMap.get(was);
        if (mapped != null && mapped !== now) fail(`${at}: expiry ${was} maps to both ${mapped} and ${now}`);
        expiryMap.set(was, now);
        counts.expiryNewPrimaryDate += 1;
      }
    });
    const targets = [...expiryMap.values()];
    if (new Set(targets).size !== targets.length) fail(`${product.productName} (${product.productCode}): two master expiries merged onto one date`);
  }

  console.log(JSON.stringify(counts, null, 2));
  for (const msg of hard) console.log("  ", msg);
  check("every seed product has its source block", !hard.some((m) => m.includes("no source block")));
  console.log(`seed ${seedPath}`);
  check(`${counts.legs} seed legs compared with their master cells`, counts.legs === seed.reduce((n, p) => n + p.legs.length, 0));
  check("option leg differences outside the parser's standing rules", hardCount === 0, String(hardCount));
  console.log(failures ? `\nverify-master-legs FAILED (${failures})` : "\nverify-master-legs PASSED");
  process.exit(failures ? 1 : 0);
}

main();
