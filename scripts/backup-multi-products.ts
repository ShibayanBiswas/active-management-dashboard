/**
 * Read-only backup of the Atlas multi book before a publish. Exports every document in
 * `active_management.multi_products` (products and the book-meta document) as Extended JSON, and
 * prints the book meta against this checkout's seed so a desk edit made since the last deploy is
 * visible before it is overwritten. Writes nothing to Atlas.
 * Run: npx tsx scripts/backup-multi-products.ts [out.json]
 * Default out: ../atlas-backups/<db>.<collection>.<YYYY-MM-DD>.json (outside the repo); an
 * existing file is never overwritten.
 */
import fs from "node:fs";
import path from "node:path";

import { BSON } from "mongodb";

import { loadEnvLocal } from "./load-env";

loadEnvLocal();

import { COLLECTIONS, getDb } from "../lib/db/mongo";
import { MULTI_SEED_SHAPE } from "../lib/data/multi-load";

async function main() {
  const db = await getDb();
  if (!db) {
    console.error("MongoDB unavailable — check MONGODB_URI");
    process.exit(1);
  }
  const name = COLLECTIONS.multiProducts;
  const docs = await db.collection(name).find({}).toArray();
  const day = new Date().toISOString().slice(0, 10);
  const out = path.resolve(process.argv[2] ?? path.join(process.cwd(), "..", "atlas-backups", `${db.databaseName}.${name}.${day}.json`));
  if (fs.existsSync(out)) throw new Error(`${out} exists; pass another path`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, BSON.EJSON.stringify(docs, { relaxed: false }));
  const meta = docs.find((doc) => doc.kind === "book-meta");
  const products = docs.filter((doc) => doc.kind !== "book-meta");
  console.log(
    JSON.stringify(
      {
        out,
        bytes: fs.statSync(out).size,
        database: db.databaseName,
        collection: name,
        documents: docs.length,
        products: products.length,
        activeProducts: products.filter((doc) => doc.isActive === true).length,
        meta: meta && {
          productCount: meta.productCount,
          legCount: meta.legCount,
          source: meta.source,
          updatedAt: meta.updatedAt,
          seedFingerprint: meta.seedFingerprint,
          baseSeedFingerprint: meta.baseSeedFingerprint,
        },
        thisCheckoutSeed: MULTI_SEED_SHAPE,
        metaMatchesThisSeed: meta?.seedFingerprint === MULTI_SEED_SHAPE.fingerprint,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
