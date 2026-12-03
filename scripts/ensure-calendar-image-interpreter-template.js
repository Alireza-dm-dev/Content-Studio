#!/usr/bin/env node
// Safe provisioning of the calendar-reference-image-interpreter template for an
// existing installation. Create-only: an existing (possibly customised) template
// is left exactly as it is, and nothing else in the database is touched.
//
// Usage:
//   node scripts/ensure-calendar-image-interpreter-template.js --check
//   node scripts/ensure-calendar-image-interpreter-template.js --apply

import { PrismaClient } from "../lib/generated/prisma/client.ts";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import path from "path";
import { fileURLToPath } from "url";
import { ensureImageInterpreterTemplateRow } from "../lib/calendar-image-template.js";
import { CALENDAR_IMAGE_INTERPRETER_TEMPLATE_SLUG as SLUG } from "../lib/default-prompt-templates.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dbUrl = process.env.DATABASE_URL ?? "file:" + path.join(__dirname, "../dev.db");
const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: dbUrl }) });

async function main() {
  if (!process.argv.includes("--apply")) {
    const existing = await prisma.promptTemplate.findUnique({ where: { slug: SLUG }, select: { id: true } });
    console.log(existing ? "Template present." : "Template not found.");
    if (!existing) process.exitCode = 1;
    return;
  }
  const result = await ensureImageInterpreterTemplateRow(prisma);
  console.log(result === "created" ? "Template created." : "Template already present; left unchanged.");
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
