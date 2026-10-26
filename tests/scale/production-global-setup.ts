import { loadProductionScaleEnvironment } from "./helpers/production-environment";

export default async function setup(): Promise<void> {
  loadProductionScaleEnvironment();
  const { migrateTestDb } = await import("../helpers/migrate");
  await migrateTestDb();
}
