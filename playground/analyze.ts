/**
 * Print how well ranging works per device pair, from the ground-truth records the playground saved.
 *
 *   bun run analyze [dir]     (default: playground/recordings)
 */
import { join } from "node:path";
import { analyze, formatAnalysis, loadRecords } from "./analysis";

const dir = process.argv[2] ?? join(import.meta.dir, "recordings");
const records = await loadRecords(dir).catch((err: unknown) => {
  console.error(`Cannot read ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
if (records.length === 0) {
  console.error(
    `No ground-truth records in ${dir}. Run "Test at known distance" in the playground first.`,
  );
  process.exit(1);
}
console.log(formatAnalysis(analyze(records)));
