/**
 * Seeds bot/eval/golden.json from bot/config/examples.json using
 * extractReferencedTables. Existing entries (same question) are preserved.
 * Usage: npx tsx eval/seedGolden.ts
 */
import fs from 'fs';
import path from 'path';
import { extractReferencedTables } from 'nlsql';

const examples: Array<{ question: string; sql: string }> = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../config/examples.json'), 'utf8')
);
const goldenPath = path.resolve(__dirname, 'golden.json');
const existing: Array<{ question: string; expectedTables: string[] }> = fs.existsSync(goldenPath)
  ? JSON.parse(fs.readFileSync(goldenPath, 'utf8'))
  : [];
const seen = new Set(existing.map((g) => g.question));

for (const ex of examples) {
  if (seen.has(ex.question)) continue;
  const expectedTables = extractReferencedTables(ex.sql);
  if (expectedTables.length > 0) existing.push({ question: ex.question, expectedTables });
}
fs.writeFileSync(goldenPath, JSON.stringify(existing, null, 2) + '\n');
console.log(`golden.json: ${existing.length} entries`);
