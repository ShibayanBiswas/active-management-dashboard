/**
 * Collate Main Master products from every FY XLSM into one unique-ISIN book.
 * Identity = Product Code (desk ISIN / series code). Blank/zero Required Quantity
 * legs are already dropped by parseProductMasterBook. Sorted by trade date ascending.
 * Each file is reconciled with the Primary product register (scripts/reconcile-primary.ts);
 * the report lands in audit-logs/primary-reconciliation/collate-report.json.
 * Flags: --no-persist skips the Mongo write, --no-reconcile parses the masters as typed.
 */
import fs from "node:fs";
import path from "node:path";

import { loadEnvLocal } from "./load-env";
import { persistMultiProducts } from "../lib/data/multi-load";
import { syncUnwindExpiries } from "./sync-observation-expiries";
import { isinKey, uniqueProductsByIsin } from "../lib/multi/product-key";
import type { ProductMaster } from "../lib/types";
import { parseProductMasterBook } from "../lib/workbook/parse-multi-master";
import { MAIN_MASTER_FILES } from "./main-master-files";
import { emptyReport, enrichFromRegister, loadPrimaryRegister, rowReconciler } from "./reconcile-primary";

loadEnvLocal();

const FILES = MAIN_MASTER_FILES;

function tradeTime(product: ProductMaster): number {
  const t = Date.parse(product.tradeDate);
  return Number.isFinite(t) ? t : 0;
}

function byTradeDate(a: ProductMaster, b: ProductMaster): number {
  const dt = tradeTime(a) - tradeTime(b);
  if (dt !== 0) return dt;
  return a.productCode.localeCompare(b.productCode);
}

function score(product: ProductMaster): number {
  // Prefer richer live books when the same ISIN appears in multiple FY files.
  return product.legs.length * 1_000_000 + Math.abs(product.mobilization);
}

function mergePrefer(a: ProductMaster, b: ProductMaster): ProductMaster {
  if (score(b) > score(a)) return b;
  if (score(a) > score(b)) return a;
  // Same richness — keep later trade date (fresher economics on the master).
  return tradeTime(b) >= tradeTime(a) ? b : a;
}

async function main() {
  const report = emptyReport();
  const register = process.argv.includes("--no-reconcile") ? null : loadPrimaryRegister(report);
  if (register) console.log("Primary register rows", report.register.rows, report.register.bySheet);
  const byIsin = new Map<string, { product: ProductMaster; source: string }>();
  let rawTotal = 0;
  let rawLegs = 0;

  for (const file of FILES) {
    if (!fs.existsSync(file.path)) {
      console.error("MISSING", file.label, file.path);
      process.exit(1);
    }
    console.log("\nParsing", file.label, "…");
    const started = Date.now();
    const buf = fs.readFileSync(file.path);
    const products = parseProductMasterBook(
      buf,
      undefined,
      register ? { reconcileRows: rowReconciler(register, file.label, report) } : undefined,
    );
    const legs = products.reduce((n, p) => n + p.legs.length, 0);
    rawTotal += products.length;
    rawLegs += legs;
    console.log(
      `  → ${products.length} products / ${legs} live legs in ${((Date.now() - started) / 1000).toFixed(1)}s`,
    );

    for (const product of products) {
      if (!product.legs.length) continue;
      const key = isinKey(product);
      const prev = byIsin.get(key);
      if (!prev) {
        byIsin.set(key, { product, source: file.label });
        continue;
      }
      const winner = mergePrefer(prev.product, product);
      byIsin.set(key, {
        product: winner,
        source: winner === product ? file.label : prev.source,
      });
    }
  }

  const collated = uniqueProductsByIsin(
    [...byIsin.values()]
      .map((entry) => entry.product)
      .sort(byTradeDate),
  );

  const legCount = collated.reduce((n, p) => n + p.legs.length, 0);
  const codes = new Set(collated.map(isinKey));
  console.log("\n=== Collation ===");
  console.log("raw products across files", rawTotal, "raw live legs", rawLegs);
  console.log("unique ISINs (product codes)", codes.size);
  console.log("collated products", collated.length, "live legs", legCount);
  console.log(
    "first",
    collated[0]?.tradeDate?.slice(0, 10),
    collated[0]?.productName,
    collated[0]?.productCode,
  );
  console.log(
    "last",
    collated[collated.length - 1]?.tradeDate?.slice(0, 10),
    collated[collated.length - 1]?.productName,
    collated[collated.length - 1]?.productCode,
  );

  if (codes.size !== collated.length) {
    console.error("FAIL unique ISIN count mismatch");
    process.exit(1);
  }

  const expirySync = syncUnwindExpiries(collated);
  console.log("new primary expiry sync", expirySync);

  if (register) {
    enrichFromRegister(collated, register, report);
    // The register can move a trade date, so the book is sorted again.
    collated.sort(byTradeDate);
    for (const [key, entry] of byIsin) report.productSources[key] = entry.source;
    const reportPath = path.join(process.cwd(), "audit-logs/primary-reconciliation/collate-report.json");
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log("primary reconciliation", {
      blankCodeBlocksDropped: report.blankCodeBlocksDropped.length,
      codesRekeyed: report.codesRekeyed.length,
      listingsDropped: report.listingsDropped.length,
      factsOverridden: report.factsOverridden.length,
      factsKept: report.factsKept.length,
      legFlags: report.legFlags.length,
      isinAttached: report.isinAttached,
      productMatch: report.productMatch,
      ownerItems: report.owner.length,
    });
    console.log("wrote", reportPath);
  }

  const jsonPath = path.join(process.cwd(), "lib/data/multi-products-seed.json");
  fs.writeFileSync(jsonPath, JSON.stringify(collated));
  console.log("wrote", jsonPath, fs.statSync(jsonPath).size);

  if (process.argv.includes("--no-persist")) {
    console.log("mongo persist skipped (--no-persist)");
  } else {
    const persisted = await persistMultiProducts(collated, "collate-fy21-to-fy27");
    console.log("mongo persisted", persisted);
  }
  console.log("Next: npm run build:samples");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
