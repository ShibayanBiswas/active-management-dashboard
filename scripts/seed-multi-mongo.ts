/**
 * Write the multi book in lib/data/multi-products-seed.json to Atlas
 * `active_management.multi_products`, and nothing else (npm run seed also resets the active vol
 * surface). persistMultiProducts deletes every `bookKey: "multi-desk"` document, inserts the
 * seed's products, and writes the book-meta document with this checkout's seed fingerprint, so
 * run it from the commit that is deployed. Back the collection up first
 * (scripts/backup-multi-products.ts).
 * Run: npx tsx scripts/seed-multi-mongo.ts
 */
import { loadEnvLocal } from "./load-env";

loadEnvLocal();

import multi from "../lib/data/multi-products-seed.json";
import { MULTI_SEED_SHAPE, persistMultiProducts } from "../lib/data/multi-load";
import { COLLECTIONS, getDb } from "../lib/db/mongo";
import type { ProductMaster } from "../lib/types";

async function main() {
  const products = multi as ProductMaster[];
  console.log("URI set:", Boolean(process.env.MONGODB_URI), "database:", process.env.MONGODB_DB ?? "active_management");
  console.log("seed", MULTI_SEED_SHAPE);
  const ok = await persistMultiProducts(products, "primary-reconciliation-seed");
  console.log("persisted", ok);
  if (!ok) process.exit(1);
  // Read back from Atlas itself (loadMultiProducts would return the in-memory copy).
  const db = await getDb();
  const col = db!.collection(COLLECTIONS.multiProducts);
  const stored = await col.countDocuments({ bookKey: "multi-desk", isActive: true, kind: { $ne: "book-meta" } });
  const meta = await col.findOne({ bookKey: "multi-desk", kind: "book-meta" });
  console.log("atlas products", stored, "meta", meta?.productCount, meta?.legCount, meta?.seedFingerprint === MULTI_SEED_SHAPE.fingerprint);
  process.exit(stored === products.length && meta?.seedFingerprint === MULTI_SEED_SHAPE.fingerprint ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
