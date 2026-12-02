import { FINAL_SCHEMA_DDL } from "./final-schema.js";
import { type StorageMigration, syncMigration } from "./types.js";

export const baselineMigration: StorageMigration = syncMigration({
  version: 1,
  name: "baseline",
  up(db) {
    db.exec(FINAL_SCHEMA_DDL);
  },
});
