/**
 * Reconcile the Unwinding Main Masters with the Primary product register. Collate only:
 * desk uploads never call this, so their parse is unchanged.
 *
 * The Main Masters carry no ISIN column. Their Product Code is the series code, so a
 * product is matched to the register twice: by series (Product Code to Product Series)
 * and by name (product family and number to Product Name). Both keys landing on the same
 * ISIN is a match. Block rules (whole blocks of rows only, never a cell):
 *
 * 1. Blank-code drafts. A block whose Product Code is blank on every row is dropped instead
 *    of inheriting the previous product's code through fill-down.
 * 2. Copied codes. A block whose name is a different register product than its code moves
 *    to its name's series when the register's Trade Amount for that name equals the block's
 *    Mobilization and the code's own row does not, or when both do and only the name's
 *    payoff formula is the block's.
 * 3. Duplicate listings. When one series is listed more than once in a file with different
 *    legs or mobilisation, the one listing whose name, payoff formula and mobilisation match
 *    the register is kept (the register's exact spelling breaks a tie) and the others are
 *    dropped. With no single match, every listing stays and the product is flagged.
 *
 * Product facts, by role (enrichFromRegister):
 * - the client's contractual terms take the register: Contingent Coupon, Trade Date,
 *   Allotment Date, Maturity Date;
 * - the hedge-linked facts the legs were built on keep the master: Initial Level, the target
 *   strikes, Face Value, Tenor Days, Mobilization; the register's observation count is
 *   recorded, because the legs keep their own expiries;
 * - a rollover phase (the register keeps the original issue's terms), a Maximizer (the book
 *   starts six months after the register allotment) and a ten-year issue (the master hedges
 *   the first term) keep the master's dates, recorded;
 * - every override and every kept difference is written to the report.
 * Option legs are never edited (scripts/verify-master-legs.ts checks that).
 */
import fs from "node:fs";
import path from "node:path";

import * as XLSX from "xlsx";

import type { ProductMaster } from "../lib/types";
import type { MasterRowEdit, MasterRowView } from "../lib/workbook/parse-multi-master";

type Phase = "" | "1" | "2" | "10";

type RegisterRow = {
  id: number;
  sheet: string;
  row: number;
  name: string;
  seriesText: string;
  series: string;
  loose: string;
  isin: string;
  phase: Phase;
  nameKey: string | null;
  initialLevel: number | null;
  targetLevel: number | null;
  tradeAmount: number | null;
  faceValue: number | null;
  coupon: number | null;
  tradeDate: string;
  allotmentDate: string;
  maturityDate: string;
  tenorDays: number | null;
  underlying: string;
  formula: string;
  /** Observation Average dates listed for the product; null when the sheet has none. */
  observations: string[] | null;
};

type Facts = {
  name: string;
  code: string;
  mobilization: number | null;
  initialLevel: number | null;
  faceValue: number | null;
  coupon: number | null;
};

type MatchKind = "both" | "series-only" | "name-only" | "conflict" | "none";

type RegisterMatch = {
  kind: MatchKind;
  series: RegisterRow | null;
  name: RegisterRow | null;
};

type RowRange = { file: string; firstRow: number; lastRow: number };

type FactChange = {
  name: string;
  code: string;
  isin: string;
  field: string;
  master: string | number | null;
  register: string | number | null;
  reason?: string;
};

type ReconcileReport = {
  register: { primary: string; supplement: string; rows: number; bySheet: Record<string, number> };
  blankCodeBlocksDropped: Array<RowRange & { name: string; legs: number; wouldMergeInto: string }>;
  codesRekeyed: Array<RowRange & { name: string; from: string; to: string; isin: string; mobilization: number; by: string }>;
  listingsDropped: Array<RowRange & { code: string; name: string; kept: string; keptFirstRow: number }>;
  /** Contractual facts the register set, with the master's value. */
  factsOverridden: FactChange[];
  /** Differences kept on the master's value, with the reason. */
  factsKept: FactChange[];
  /** Products where one strike is sold on some expiries and bought on others. */
  legFlags: Array<{ name: string; code: string; isin: string; strikes: number[] }>;
  isinAttached: number;
  productMatch: Record<MatchKind, number>;
  /** Product Code (upper case) → the FY master label its whole block was taken from. */
  productSources: Record<string, string>;
  owner: Array<{ file?: string; name: string; code: string; issue: string }>;
};

export function emptyReport(): ReconcileReport {
  return {
    register: { primary: "", supplement: "", rows: 0, bySheet: {} },
    blankCodeBlocksDropped: [],
    codesRekeyed: [],
    listingsDropped: [],
    factsOverridden: [],
    factsKept: [],
    legFlags: [],
    isinAttached: 0,
    productMatch: { both: 0, "series-only": 0, "name-only": 0, conflict: 0, none: 0 },
    productSources: {},
    owner: [],
  };
}

const ROMAN: Record<string, number> = {
  I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6, VII: 7, VIII: 8, IX: 9, X: 10, XI: 11, XII: 12, XIII: 13, XIV: 14, XV: 15,
};

function normSeries(value: unknown): string {
  return String(value ?? "")
    .toUpperCase()
    .replace(/[\s ]+/g, "")
    .replace(/[–—]/g, "-");
}

function looseSeries(value: unknown): string {
  const t = normSeries(value).replace(/-/g, "");
  const m = t.match(/^(.*?)SERIES([IVX]+|\d+)$/);
  if (!m) return t;
  const n = /^\d+$/.test(m[2]!) ? Number(m[2]) : (ROMAN[m[2]!] ?? m[2]);
  return `${m[1]}#S${n}`;
}

function phaseOf(text: unknown): Phase {
  const t = String(text ?? "").toLowerCase();
  if (/10\s*years?/.test(t)) return "10";
  if (/phase\s*(ii|2)\b/.test(t)) return "2";
  if (/phase\s*(i|1)\b/.test(t)) return "1";
  return "";
}

/** Product family and number, e.g. "nifty accelerator#1624". Phase is ignored. */
function nameKey(name: string): string | null {
  let t = name.toLowerCase().replace(/maximiser/g, "maximizer");
  t = t.replace(/\(.*?\)/g, " ").replace(/rollover/g, " ").replace(/phase\s*(iii|ii|i|[1-3])\b/g, " ");
  const m = t.match(/^(.*?)[\s\-–]*(\d{1,4})\b/);
  if (!m) return null;
  return `${m[1]!.replace(/[^a-z]+/g, " ").trim()}#${Number(m[2])}`;
}

function phaseOk(want: Phase, have: Phase): boolean {
  const w = want === "10" ? "" : want;
  const h = have === "10" ? "" : have;
  return w === "" ? h === "" || h === "1" : h === w;
}

function toNumber(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const text = String(value).trim().replace(/,/g, "");
  if (!text) return null;
  const pct = text.endsWith("%");
  const n = Number(pct ? text.slice(0, -1).trim() : text);
  if (!Number.isFinite(n)) return null;
  return pct ? n / 100 : n;
}

function asCoupon(value: unknown): number | null {
  const n = toNumber(value);
  if (n == null) return null;
  return n > 5 ? n / 100 : n;
}

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

function toYmd(value: unknown): string {
  if (value == null || value === "") return "";
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const d = new Date(Math.round(value.getTime() / 86_400_000) * 86_400_000);
    return d.toISOString().slice(0, 10);
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(Date.UTC(1899, 11, 30) + Math.round(value) * 86_400_000).toISOString().slice(0, 10);
  }
  const text = String(value).trim();
  const m = text.match(/^(\d{1,2})[-/ ]([A-Za-z]{3})[-/ ](\d{2,4})$/);
  if (m) {
    const month = MONTHS[m[2]!.toLowerCase()];
    if (month == null) return "";
    let year = Number(m[3]);
    if (year < 100) year += 2000;
    return `${year}-${String(month + 1).padStart(2, "0")}-${m[1]!.padStart(2, "0")}`;
  }
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return iso ? `${iso[1]}-${iso[2]}-${iso[3]}` : "";
}

function observationDates(cells: unknown[]): string[] | null {
  const dates = [...new Set(cells.map(toYmd).filter(Boolean))].sort();
  return dates.length ? dates : null;
}

type Grid = unknown[][];

function sheetGrid(wb: XLSX.WorkBook, name: string): Grid {
  const sheet = wb.Sheets[name];
  if (!sheet) return [];
  return XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: null, raw: true });
}

function headerIndex(grid: Grid, marker: string): number {
  for (let i = 0; i < Math.min(grid.length, 6); i += 1) {
    if ((grid[i] ?? []).some((c) => String(c ?? "").trim() === marker)) return i;
  }
  return -1;
}

function columnOf(headers: string[], ...names: string[]): number {
  for (const name of names) {
    const exact = headers.findIndex((h) => h === name);
    if (exact >= 0) return exact;
  }
  for (const name of names) {
    const prefix = headers.findIndex((h) => h.startsWith(name));
    if (prefix >= 0) return prefix;
  }
  return -1;
}

class PrimaryRegister {
  readonly rows: RegisterRow[] = [];
  private bySeries = new Map<string, RegisterRow[]>();
  private byLoose = new Map<string, RegisterRow[]>();
  private byName = new Map<string, RegisterRow[]>();

  add(row: Omit<RegisterRow, "id" | "series" | "loose" | "nameKey" | "phase"> & { phaseText: string }) {
    const { phaseText, ...rest } = row;
    const full: RegisterRow = {
      ...rest,
      id: this.rows.length,
      series: normSeries(row.seriesText),
      loose: looseSeries(row.seriesText),
      nameKey: nameKey(row.name),
      phase: phaseOf(`${phaseText} ${row.name}`),
    };
    this.rows.push(full);
    const push = (map: Map<string, RegisterRow[]>, key: string | null) => {
      if (!key) return;
      const list = map.get(key) ?? [];
      list.push(full);
      map.set(key, list);
    };
    push(this.bySeries, full.series);
    push(this.byLoose, full.loose);
    push(this.byName, full.nameKey);
  }

  private factScore(row: RegisterRow, facts: Facts): number {
    const close = (a: number | null, b: number | null, tol: number) => a != null && b != null && Math.abs(a - b) <= tol;
    let score = 0;
    if (close(facts.initialLevel, row.initialLevel, 0.5)) score += 1;
    if (close(facts.mobilization, row.tradeAmount, 0.5)) score += 1;
    if (close(facts.faceValue, row.faceValue, 0.5)) score += 1;
    if (close(facts.coupon, row.coupon, 1e-6)) score += 1;
    return score;
  }

  private best(candidates: RegisterRow[], facts: Facts, preferSeries: boolean): RegisterRow | null {
    if (!candidates.length) return null;
    const want = phaseOf(facts.name);
    const code = normSeries(facts.code);
    const key = (row: RegisterRow): number[] => [
      preferSeries && row.series === code ? 1 : 0,
      this.factScore(row, facts),
      phaseOk(want, row.phase) ? 1 : 0,
      row.name.toLowerCase() === facts.name.trim().toLowerCase() ? 1 : 0,
      -row.id,
    ];
    let winner = candidates[0]!;
    let winnerKey = key(winner);
    for (const row of candidates.slice(1)) {
      const k = key(row);
      for (let i = 0; i < k.length; i += 1) {
        if (k[i] === winnerKey[i]) continue;
        if (k[i]! > winnerKey[i]!) {
          winner = row;
          winnerKey = k;
        }
        break;
      }
    }
    return winner;
  }

  match(facts: Facts): RegisterMatch {
    const bySeries = this.bySeries.get(normSeries(facts.code)) ?? this.byLoose.get(looseSeries(facts.code)) ?? [];
    const key = nameKey(facts.name);
    const byName = key ? (this.byName.get(key) ?? []) : [];
    const series = this.best(bySeries, facts, false);
    const name = this.best(byName, facts, true);
    const same = (a: RegisterRow, b: RegisterRow) => a.id === b.id || (a.isin !== "" && a.isin === b.isin);
    let kind: MatchKind = "none";
    if (series && name) kind = same(series, name) ? "both" : "conflict";
    else if (series) kind = "series-only";
    else if (name) kind = "name-only";
    return { kind, series, name };
  }
}

function addPrimarySheet(register: PrimaryRegister, grid: Grid, sheet: string, skip?: Set<string>): Set<string> {
  const seen = new Set<string>();
  const headers = (grid[0] ?? []).map((h) => String(h ?? "").trim());
  const col = (...names: string[]) => columnOf(headers, ...names);
  const c = {
    name: col("Product Name"),
    phase: col("Rollover Phase"),
    series: col("Product Series"),
    isin: col("ISIN Number"),
    initial: col("Initial Level"),
    target: col("Target Level"),
    amount: col("Trade Amount"),
    face: col("Price per Debenture"),
    coupon: col("Coupon Percentage"),
    trade: col("Trade Date"),
    allot: col("Allotment Date"),
    maturity: col("Maturity Date"),
    tenor: col("Tenor Days"),
    underlying: col("Underlying Index"),
    formula: col("Payoff Formula"),
    observations: [1, 2, 3, 4, 5, 6, 7].map((n) => col(`Observation Average ${n}`)),
  };
  for (let i = 1; i < grid.length; i += 1) {
    const r = grid[i] ?? [];
    const get = (j: number) => (j >= 0 ? r[j] : null);
    const name = String(get(c.name) ?? "").trim();
    const seriesText = String(get(c.series) ?? "").trim();
    if (!name && !seriesText) continue;
    const key = `${normSeries(seriesText)}|${name}`;
    seen.add(key);
    if (skip?.has(key)) continue;
    register.add({
      sheet,
      row: i + 1,
      name,
      seriesText,
      isin: String(get(c.isin) ?? "").trim().toUpperCase(),
      phaseText: String(get(c.phase) ?? ""),
      initialLevel: toNumber(get(c.initial)),
      targetLevel: toNumber(get(c.target)),
      tradeAmount: toNumber(get(c.amount)),
      faceValue: toNumber(get(c.face)),
      coupon: asCoupon(get(c.coupon)),
      tradeDate: toYmd(get(c.trade)),
      allotmentDate: toYmd(get(c.allot)),
      maturityDate: toYmd(get(c.maturity)),
      tenorDays: toNumber(get(c.tenor)),
      underlying: String(get(c.underlying) ?? "").trim(),
      formula: String(get(c.formula) ?? "").trim(),
      observations: observationDates(c.observations.map(get)),
    });
  }
  return seen;
}

function addMaximizerSheet(register: PrimaryRegister, grid: Grid, sheet: string) {
  const at = headerIndex(grid, "Name on Signup Form");
  if (at < 0) return;
  const headers = (grid[at] ?? []).map((h) => String(h ?? "").trim());
  const col = (...names: string[]) => columnOf(headers, ...names);
  const c = {
    name: col("Name on Signup Form"),
    series: col("Series"),
    isin: col("ISIN No."),
    initial: col("Actual Entry Level"),
    target: col("Target Nifty"),
    amount: col("Original Amount"),
    face: col("Issue Price per deb.", "Face Value"),
    coupon: col("Coupon (%)"),
    trade: col("Trade Date"),
    allot: col("Allotment Date"),
    maturity: col("Maturity"),
    tenor: col("Total Tenure"),
    formula: col("Formulae"),
    observations: [1, 2, 3, 4, 5, 6].map((n) => col(`Avg. ${n}`)),
  };
  for (let i = at + 1; i < grid.length; i += 1) {
    const r = grid[i] ?? [];
    const get = (j: number) => (j >= 0 ? r[j] : null);
    const seriesText = String(get(c.series) ?? "").trim();
    if (!seriesText) continue;
    register.add({
      sheet,
      row: i + 1,
      name: String(get(c.name) ?? "").trim(),
      seriesText,
      isin: String(get(c.isin) ?? "").trim().toUpperCase(),
      phaseText: "",
      initialLevel: toNumber(get(c.initial)),
      targetLevel: toNumber(get(c.target)),
      tradeAmount: toNumber(get(c.amount)),
      faceValue: toNumber(get(c.face)),
      coupon: asCoupon(get(c.coupon)),
      tradeDate: toYmd(get(c.trade)),
      allotmentDate: toYmd(get(c.allot)),
      maturityDate: toYmd(get(c.maturity)),
      tenorDays: toNumber(get(c.tenor)),
      underlying: "Nifty",
      formula: String(get(c.formula) ?? "").trim(),
      observations: observationDates(c.observations.map(get)),
    });
  }
}

/** DMF rows are client allocations, so only identity (series, ISIN, name, levels) is taken. */
function addDmfSheet(register: PrimaryRegister, grid: Grid, sheet: string) {
  const at = headerIndex(grid, "Product code & series");
  if (at < 0) return;
  const headers = (grid[at] ?? []).map((h) => String(h ?? "").trim());
  const col = (...names: string[]) => columnOf(headers, ...names);
  const c = {
    name: col("Product Name"),
    series: col("Product code & series"),
    code: col("Product code"),
    isin: col("ISIN"),
    initial: col("Nifty level"),
    target: col("Target"),
    face: col("Price per bond"),
    allot: col("Allotment date"),
    maturity: col("Maturity date"),
    formula: col("Formulae"),
  };
  const seen = new Set<string>();
  for (let i = at + 1; i < grid.length; i += 1) {
    const r = grid[i] ?? [];
    const get = (j: number) => (j >= 0 ? r[j] : null);
    const seriesText = String(get(c.series) ?? get(c.code) ?? "").trim();
    if (!seriesText || seen.has(normSeries(seriesText))) continue;
    seen.add(normSeries(seriesText));
    register.add({
      sheet,
      row: i + 1,
      name: String(get(c.name) ?? "").trim(),
      seriesText,
      isin: String(get(c.isin) ?? "").trim().toUpperCase(),
      phaseText: "",
      initialLevel: toNumber(get(c.initial)),
      targetLevel: toNumber(get(c.target)),
      tradeAmount: null,
      faceValue: toNumber(get(c.face)),
      coupon: null,
      tradeDate: "",
      allotmentDate: toYmd(get(c.allot)),
      maturityDate: toYmd(get(c.maturity)),
      tenorDays: null,
      underlying: "Nifty",
      formula: String(get(c.formula) ?? "").trim(),
      observations: null,
    });
  }
}

/**
 * The Primary master (NEW PRIMARY, plus Rollover rows NEW PRIMARY lacks) is the register.
 * Maximizer and DMF products are not on it; the Desktop SP copy's Maximizer and DMF sheets
 * stand in for them.
 */
export function loadPrimaryRegister(report: ReconcileReport): PrimaryRegister {
  const root = process.cwd();
  const primary = path.resolve(root, process.env.PRIMARY_MASTER ?? "../Primary SP Dashboard/New Product Master_.xlsx");
  const supplement = path.resolve(root, process.env.PRIMARY_MASTER_SUPPLEMENT ?? "../New Product Master_SP_.xlsx");
  if (!fs.existsSync(primary)) throw new Error(`Primary master not found: ${primary} (set PRIMARY_MASTER)`);
  const register = new PrimaryRegister();
  const wb = XLSX.read(fs.readFileSync(primary), { type: "buffer", cellDates: true, sheets: ["NEW PRIMARY", "Rollover"] });
  const seen = addPrimarySheet(register, sheetGrid(wb, "NEW PRIMARY"), "NEW PRIMARY");
  addPrimarySheet(register, sheetGrid(wb, "Rollover"), "Rollover", seen);
  if (fs.existsSync(supplement)) {
    const sp = XLSX.read(fs.readFileSync(supplement), { type: "buffer", cellDates: true, sheets: ["Maximizer", "DMF"] });
    addMaximizerSheet(register, sheetGrid(sp, "Maximizer"), "SP Maximizer");
    addDmfSheet(register, sheetGrid(sp, "DMF"), "SP DMF");
  } else {
    console.warn(`Primary supplement not found: ${supplement}; Maximizer and DMF products stay unmatched.`);
  }
  report.register.primary = primary;
  report.register.supplement = fs.existsSync(supplement) ? supplement : "";
  report.register.rows = register.rows.length;
  for (const row of register.rows) report.register.bySheet[row.sheet] = (report.register.bySheet[row.sheet] ?? 0) + 1;
  return register;
}

function compactFormula(formula: string): string {
  return formula.replace(/\s+/g, "").replace(/%%/g, "%").toUpperCase();
}

/** The register's Trade Amount is the block's mobilisation (a Maximizer is issued at ₹1,04,000). */
function sameMobilization(row: RegisterRow, mobilization: number): boolean {
  if (row.tradeAmount == null) return false;
  if (Math.abs(row.tradeAmount - mobilization) < 0.5) return true;
  return row.sheet === "SP Maximizer" && Math.abs(row.tradeAmount * 1.04 - mobilization) < 0.5;
}

type Block = { rows: MasterRowView[]; code: string };

/** Block rules 1–3 for one Main Master file. Rows are only re-keyed or dropped, block by block. */
export function rowReconciler(register: PrimaryRegister, file: string, report: ReconcileReport) {
  return (rows: MasterRowView[]): Map<number, MasterRowEdit> => {
    const edits = new Map<number, MasterRowEdit>();
    const setCode = (block: Block, code: string) => {
      block.code = code;
      for (const row of block.rows) edits.set(row.index, { code });
    };
    const drop = (block: Block) => {
      for (const row of block.rows) edits.set(row.index, { drop: true });
    };
    const range = (block: Block): RowRange => ({
      file,
      firstRow: block.rows[0]!.sheetRow,
      lastRow: block.rows[block.rows.length - 1]!.sheetRow,
    });

    // A product block is a run of rows under one name, the way the master numbers its products.
    const blocks: Block[] = [];
    for (const row of rows) {
      const last = blocks[blocks.length - 1];
      if (last && last.rows[0]!.name === row.name) last.rows.push(row);
      else blocks.push({ rows: [row], code: row.code });
    }
    const isLeg = (row: MasterRowView) => row.reqQuantity != null && row.optionType !== "" && row.strike != null;
    const factsOf = (block: Block): Facts => ({
      name: block.rows[0]!.name,
      code: block.code,
      mobilization: block.rows[0]!.mobilization || null,
      initialLevel: block.rows[0]!.initialLevel || null,
      faceValue: block.rows[0]!.faceValue || null,
      coupon: block.rows[0]!.coupon,
    });
    const formulaOf = (block: Block) => compactFormula(block.rows[0]!.formula);

    const live: Block[] = [];
    for (const block of blocks) {
      const first = block.rows[0]!;
      // Rule 1: a block with no Product Code of its own is a draft, not part of the product above it.
      if (block.rows.every((row) => row.codeWasBlank)) {
        drop(block);
        report.blankCodeBlocksDropped.push({
          ...range(block),
          name: first.name,
          legs: block.rows.filter(isLeg).length,
          wouldMergeInto: first.code,
        });
        continue;
      }
      // Rule 2: a copied sibling code moves to the series of the product the block is.
      const m = register.match(factsOf(block));
      if (m.kind === "conflict" && m.name && m.series) {
        const mob = first.mobilization;
        const nameOk = sameMobilization(m.name, mob);
        const seriesOk = sameMobilization(m.series, mob);
        const byFormula =
          nameOk &&
          seriesOk &&
          m.name.formula !== "" &&
          formulaOf(block) === compactFormula(m.name.formula) &&
          formulaOf(block) !== compactFormula(m.series.formula);
        if ((nameOk && !seriesOk) || byFormula) {
          const from = block.code;
          setCode(block, m.name.seriesText);
          report.codesRekeyed.push({
            ...range(block),
            name: first.name,
            from,
            to: block.code,
            isin: m.name.isin,
            mobilization: mob,
            by: byFormula ? "mobilisation and payoff formula" : "mobilisation",
          });
        }
      }
      live.push(block);
    }

    // Rule 3: one series listed more than once with different legs keeps the register's listing.
    const bySeries = new Map<string, Block[]>();
    for (const block of live) {
      const key = normSeries(block.code);
      bySeries.set(key, [...(bySeries.get(key) ?? []), block]);
    }
    const signature = (block: Block) =>
      block.rows
        .filter(isLeg)
        .map((row) => `${row.optionType}|${row.strike}|${row.expiry}|${Math.abs(row.spreads ?? 0)}|${row.reqQuantity}|${row.mobilization}`)
        .sort()
        .join(";");
    for (const [, group] of bySeries) {
      if (group.length < 2 || new Set(group.map(signature)).size < 2) continue;
      const matching = group.flatMap((block) => {
        const m = register.match(factsOf(block));
        const ok =
          m.kind === "both" &&
          m.series != null &&
          m.series.formula !== "" &&
          formulaOf(block) === compactFormula(m.series.formula) &&
          sameMobilization(m.series, block.rows[0]!.mobilization);
        return ok ? [{ block, name: m.series!.name }] : [];
      });
      const exact = matching.filter((item) => item.block.rows[0]!.name.trim() === item.name.trim());
      const keep = matching.length === 1 ? matching[0]! : exact.length === 1 ? exact[0]! : null;
      if (!keep) {
        const listings = group.map((block) => `${block.rows[0]!.name} (rows ${block.rows[0]!.sheetRow}–${block.rows[block.rows.length - 1]!.sheetRow})`);
        report.owner.push({
          file,
          name: listings.join(" / "),
          code: group[0]!.code,
          issue: `Listed ${group.length} times with different legs or mobilisation, and ${matching.length ? "more than one listing" : "no listing"} matches the register's name, payoff formula and mobilisation. The book keeps every listing (facts from the first).`,
        });
        continue;
      }
      for (const block of group) {
        if (block === keep.block) continue;
        drop(block);
        report.listingsDropped.push({
          ...range(block),
          code: block.code,
          name: block.rows[0]!.name,
          kept: keep.block.rows[0]!.name,
          keptFirstRow: keep.block.rows[0]!.sheetRow,
        });
      }
    }
    return edits;
  };
}

const day = (iso: string) => String(iso ?? "").slice(0, 10);

/** Product facts by role, the ISIN and the leg flags, on the collated book. */
export function enrichFromRegister(products: ProductMaster[], register: PrimaryRegister, report: ReconcileReport) {
  for (const product of products) {
    const m = register.match({
      name: product.productName,
      code: product.productCode,
      mobilization: product.mobilization || null,
      initialLevel: product.initialNiftyLevel || null,
      faceValue: product.faceValue || null,
      coupon: product.coupon,
    });
    report.productMatch[m.kind] += 1;
    if (m.kind !== "both" || !m.series) continue;
    const hit = m.series;
    if (hit.isin) {
      product.isin = hit.isin;
      report.isinAttached += 1;
    }
    const change = (field: string, master: string | number | null, value: string | number | null, reason?: string): FactChange => ({
      name: product.productName,
      code: product.productCode,
      isin: hit.isin,
      field,
      master,
      register: value,
      ...(reason ? { reason } : {}),
    });
    const phased = hit.phase === "1" || hit.phase === "2" || /phase/i.test(product.productName);
    const maximizer = hit.sheet === "SP Maximizer";
    const tenYear = hit.tenorDays != null && hit.tenorDays >= 3000 && product.tenorDays < hit.tenorDays - 7;
    const rollover = "rollover phase: the register keeps the original issue's terms";
    const maximizerStart = "Maximizer: the book starts six months after the register allotment";
    const firstTerm = "ten-year issue: the master hedges the first term";
    const hedge = "hedge-linked: the legs were built on the master's value";

    // Contractual terms: the register wins unless the difference is structural.
    if (hit.coupon != null && Math.abs(hit.coupon - product.coupon) > 1e-9) {
      if (phased) report.factsKept.push(change("coupon", product.coupon, hit.coupon, rollover));
      else {
        report.factsOverridden.push(change("coupon", product.coupon, hit.coupon));
        product.coupon = hit.coupon;
      }
    }
    const dates: Array<["tradeDate" | "allotmentDate" | "maturityDate", string, string | null]> = [
      ["tradeDate", hit.tradeDate, phased ? rollover : null],
      ["allotmentDate", hit.allotmentDate, phased ? rollover : maximizer ? maximizerStart : null],
      ["maturityDate", hit.maturityDate, phased ? rollover : maximizer ? maximizerStart : tenYear ? firstTerm : null],
    ];
    for (const [field, value, reason] of dates) {
      if (!value || value === day(product[field])) continue;
      if (reason) {
        report.factsKept.push(change(field, day(product[field]), value, reason));
        continue;
      }
      report.factsOverridden.push(change(field, day(product[field]), value));
      product[field] = `${value}T00:00:00.000Z`;
      // The desk keeps Delta Date on the trade date (a Desk Book edit sets both).
      if (field === "tradeDate") product.deltaDate = product.tradeDate;
    }
    const expiries = new Set(product.legs.map((leg) => day(leg.expiry))).size;
    if (hit.observations && hit.observations.length !== expiries) {
      report.factsKept.push(change("observationCount", expiries, hit.observations.length, "register count recorded; option legs keep their own expiries"));
    }

    // Hedge-linked facts: the master's value stays.
    const kept = (field: string, master: number, value: number | null, reason: string) => {
      if (value != null && Math.abs(value - master) > 0.5) report.factsKept.push(change(field, master, value, reason));
    };
    kept("initialLevel", product.initialNiftyLevel, hit.initialLevel, phased ? rollover : hedge);
    kept("faceValue", product.faceValue, hit.faceValue, phased ? rollover : hedge);
    kept("tenorDays", product.tenorDays, hit.tenorDays, phased ? rollover : maximizer ? maximizerStart : tenYear ? firstTerm : hedge);
    if (hit.tradeAmount != null && !sameMobilization(hit, product.mobilization)) {
      kept("mobilization", product.mobilization, hit.tradeAmount, phased ? rollover : hedge);
    }
    const target = hit.targetLevel;
    if (target != null && !product.legs.some((leg) => Math.abs(leg.strike - target) < 0.6)) {
      report.factsKept.push(change("targetLevelInStrikes", null, target, phased ? rollover : hedge));
    }

    // One strike sold on some expiries and bought on others (Gearing Accelerator 159's pattern).
    const sides = new Map<string, { strike: number; sell: Set<string>; buy: Set<string> }>();
    for (const leg of product.legs) {
      const key = `${leg.optionType}|${leg.strike}`;
      const entry = sides.get(key) ?? { strike: leg.strike, sell: new Set<string>(), buy: new Set<string>() };
      (leg.originalSide === "Sell" ? entry.sell : entry.buy).add(day(leg.expiry));
      sides.set(key, entry);
    }
    const switching = [...sides.values()]
      .filter((entry) => entry.sell.size > 0 && entry.buy.size > 0 && [...entry.sell].every((d) => !entry.buy.has(d)))
      .map((entry) => entry.strike);
    if (switching.length) report.legFlags.push({ name: product.productName, code: product.productCode, isin: hit.isin, strikes: switching });
  }
}
