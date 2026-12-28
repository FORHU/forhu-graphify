import GraphDocumentRepo from "../../src/repositories/graph-document.repository";
import UsageReportRepo from "../../src/repositories/usage-report.repository";
import { stub } from "./stub";

/** Stands in for the UsageReport table, so specs that spend tokens never open a database. Ids are u1, u2...;
 * a case whose tenant the caller doesn't pass is found to be in tenant "PH". */
export function stubUsageReports() {
  let n = 0;
  const created = stub(UsageReportRepo, "create", async () => `u${++n}`);
  const sent = stub(UsageReportRepo, "markSent", async () => undefined);
  const failed = stub(UsageReportRepo, "markFailed", async () => undefined);
  const tenantLookups = stub(GraphDocumentRepo, "tenantOfCase", async () => "PH");
  return { created, sent, failed, tenantLookups };
}
