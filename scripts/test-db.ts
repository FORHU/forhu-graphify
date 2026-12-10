/**
 * npm run test:db: the specs that need a real Postgres (test/db), such as Phase 5's deletion checks.
 * They run against a separate database: GRAPHIFY_TEST_DATABASE_URL, or DATABASE_URL's server with the database
 * renamed to graphify_test. It is created if missing and migrated, then the specs run. The dev database is never used.
 */
import "dotenv/config";
import { execSync } from "node:child_process";
import { PrismaClient } from "@prisma/client";

function testUrl(): { url: string; name: string } {
  const explicit = process.env.GRAPHIFY_TEST_DATABASE_URL;
  const base = explicit || process.env.DATABASE_URL;
  if (!base) throw new Error("Set DATABASE_URL (or GRAPHIFY_TEST_DATABASE_URL) in .env");
  const url = new URL(base);
  if (!explicit) url.pathname = "/graphify_test";
  const name = url.pathname.slice(1);
  if (!name.endsWith("_test")) throw new Error("The test database's name must end in _test");
  if (process.env.DATABASE_URL && new URL(process.env.DATABASE_URL).pathname === url.pathname && !explicit) {
    throw new Error("The test database must not be the dev database");
  }
  return { url: url.toString(), name };
}

async function main() {
  const { url, name } = testUrl();
  if (process.env.DATABASE_URL) {
    const admin = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
    try {
      const exists = await admin.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM pg_database WHERE datname = $1`, name);
      if (!exists.length) {
        console.log(`Creating database ${name}`);
        await admin.$executeRawUnsafe(`CREATE DATABASE "${name.replace(/"/g, "")}"`);
      }
    } finally {
      await admin.$disconnect();
    }
  }
  const env = { ...process.env, DATABASE_URL: url, NODE_ENV: "test" };
  execSync("npx prisma migrate deploy", { stdio: "inherit", env });
  execSync("npx mocha --config .mocharc.db.json", { stdio: "inherit", env });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
