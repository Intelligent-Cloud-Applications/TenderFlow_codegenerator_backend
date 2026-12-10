/**
 * Scheduled on the 1st of every month: stores the previous month's overview figures
 * for each institution and location. Re-running a month overwrites it, so retries are safe.
 * Manual run or back-fill: invoke with `{ "month": "2026-10" }` (optionally `institutionIds`, `locations`).
 */
import { buildOverviewSummary } from '../lib/summary-builder';
import { MONTH_KEY, putReport, reportKey } from '../lib/reports-store';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const pad = (n: number) => String(n).padStart(2, '0');

/** The calendar month before `now`, as seen in India (the schedule fires early on the 1st, IST). */
export function previousMonth(now = new Date()): string {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const year = ist.getUTCMonth() === 0 ? ist.getUTCFullYear() - 1 : ist.getUTCFullYear();
  const month = ist.getUTCMonth() === 0 ? 12 : ist.getUTCMonth();
  return `${year}-${pad(month)}`;
}

const list = (value: unknown, fallback: string): string[] =>
  (Array.isArray(value) ? value.map(String) : String(value || fallback).split(','))
    .map((entry) => entry.trim())
    .filter(Boolean);

export const main = async (event?: { month?: string; institutionIds?: string[]; locations?: string[] }) => {
  const month = event?.month ?? previousMonth();
  if (!MONTH_KEY.test(month)) throw new Error(`month must be YYYY-MM, got "${month}"`);
  const [year, monthNumber] = month.split('-').map(Number);
  const period = { from: `${month}-01`, to: `${month}-${pad(new Date(year, monthNumber, 0).getDate())}` };

  const institutionIds = list(event?.institutionIds ?? process.env.OVERVIEW_REPORT_INSTITUTIONS, 'PABITRA001');
  const locations = list(event?.locations ?? process.env.OVERVIEW_REPORT_LOCATIONS, 'bwp1,bhu1');

  const failures: string[] = [];
  for (const institutionId of institutionIds) {
    for (const loc of locations) {
      try {
        const summary = await buildOverviewSummary(institutionId, loc, period);
        await putReport({
          institutionId,
          report_key: reportKey(month, loc),
          month,
          location: loc,
          from: period.from,
          to: period.to,
          storedAt: new Date().toISOString(),
          summary: summary as unknown as Record<string, unknown>,
        });
        console.log(`[overview/monthly-report] stored ${institutionId} ${loc} ${month}`);
      } catch (error) {
        console.error(`[overview/monthly-report] ${institutionId} ${loc} ${month} failed`, error);
        failures.push(`${institutionId}/${loc}`);
      }
    }
  }
  // Fail the run so Lambda retries it; stored months are simply overwritten.
  if (failures.length > 0) throw new Error(`Monthly report failed for: ${failures.join(', ')}`);
  return { month, stored: institutionIds.length * locations.length };
};
