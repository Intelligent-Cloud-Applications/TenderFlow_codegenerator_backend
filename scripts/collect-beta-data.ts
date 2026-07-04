/**
 * Full dump of beta DynamoDB tables + duplicate-field report.
 * Run: npm run beta:collect
 */
import { mkdirSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import {
  BETA_TABLES,
  detectDuplicateFields,
  INSTITUTION_ID,
} from './lib/beta-tables';
import { createDocClient, scanAll } from './lib/dynamo-helpers';

async function main() {
  const docClient = createDocClient();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = resolve(__dirname, '../schema-samples/beta-data-dump');
  mkdirSync(outDir, { recursive: true });

  const summary: Record<string, unknown> = {
    collectedAt: new Date().toISOString(),
    institutionFilter: INSTITUTION_ID,
    tables: {} as Record<string, unknown>,
  };

  console.log(`Collecting beta tables (region us-east-2)...\n`);

  for (const table of BETA_TABLES) {
    console.log(`→ ${table.entity} (${table.tableName})`);
    try {
      const allRows = await scanAll(docClient, table.tableName);
      const instRows = allRows.filter(
        (r) => r.institutionId === INSTITUTION_ID || r.institution === INSTITUTION_ID,
      );
      const duplicates = detectDuplicateFields(allRows);

      const entityReport = {
        tableName: table.tableName,
        totalCount: allRows.length,
        institutionCount: instRows.length,
        fieldNames: [...new Set(allRows.flatMap((r) => Object.keys(r)))].sort(),
        duplicateFields: duplicates,
        sampleItems: allRows.slice(0, 3),
      };

      (summary.tables as Record<string, unknown>)[table.entity] = {
        tableName: table.tableName,
        totalCount: allRows.length,
        institutionCount: instRows.length,
        duplicateFields: duplicates,
        fieldNames: entityReport.fieldNames,
      };

      writeFileSync(
        resolve(outDir, `${table.entity}.json`),
        JSON.stringify({ ...entityReport, items: allRows }, null, 2),
      );

      console.log(
        `   ${allRows.length} rows total, ${instRows.length} for ${INSTITUTION_ID}, ${duplicates.length} duplicate field pairs`,
      );
      for (const d of duplicates.slice(0, 5)) {
        console.log(`   ⚠ both ${d.snake} + ${d.camel} on ${d.bothPresentCount} rows (${d.rowPct}%)`);
      }
    } catch (err) {
      console.error(`   ✗ ${(err as Error).message}`);
      (summary.tables as Record<string, unknown>)[table.entity] = { error: (err as Error).message };
    }
  }

  const summaryPath = resolve(outDir, `summary-${timestamp}.json`);
  writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
  writeFileSync(resolve(outDir, 'summary-latest.json'), JSON.stringify(summary, null, 2));

  console.log(`\nWrote per-table dumps to schema-samples/beta-data-dump/`);
  console.log(`Summary: ${summaryPath}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
