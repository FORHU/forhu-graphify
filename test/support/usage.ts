import UsageReportRepo from "../../src/repositories/usage-report.repository";
import { stub } from "./stub";

/** Stands in for the UsageReport table, so specs that spend tokens never open a database. Ids are u1, u2... */
export function stubUsageReports() {
  let n = 0;
  const created = stub(UsageReportRepo, "create", async () => `u${++n}`);
  const sent = stub(UsageReportRepo, "markSent", async () => undefined);
  const failed = stub(UsageReportRepo, "markFailed", async () => undefined);
  return { created, sent, failed };
}
