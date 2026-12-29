import { sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { App } from '../app.ts';
import { requirePermission } from '../auth/guard.ts';
import { readShop, type Tx } from '../db/client.ts';
import { assetReports } from '../reports/assets.ts';
import { customerReports } from '../reports/customers.ts';
import { gstReports } from '../reports/gst.ts';
import type { Ask, Made, Report } from '../reports/index.ts';
import { moneyReports } from '../reports/money.ts';
import { salesReports } from '../reports/sales.ts';
import { staffReports } from '../reports/staff.ts';
import { stockReports } from '../reports/stock.ts';
import { supplierReports } from '../reports/suppliers.ts';
import { AppError } from '../shared/errors.ts';
import { hasPermission } from '../shared/permissions.ts';
import { reportListResponse, reportQuery, reportResponse, type Cell } from '../shared/report-schemas.ts';
import { todayIn } from '../shared/stock-rules.ts';
import { workbook } from '../xlsx.ts';
import { planWholeShop } from './products.ts';

const REPORTS: Report[] = [...salesReports, ...stockReports, ...assetReports, ...customerReports, ...moneyReports, ...supplierReports, ...staffReports, ...gstReports];
const SHOWN = 500;
const MAX_DAYS = 366;
const FILE_ROWS = 50_000;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const dmy = (day: string) => day.split('-').reverse().join('-');

const mayOpen = (req: FastifyRequest, r: Report) =>
  r.needs.every((key) => hasPermission(req.shop.user, key)) && (!r.any || r.any.some((key) => hasPermission(req.shop.user, key)));
// Archived branches too: their past is part of the figures.
const ownBranches = (req: FastifyRequest) => [...req.shop.user.branchIds, ...req.shop.user.archivedBranchIds];

/**
 * Checks the rights and the choices, then makes the report and hands it to `use` inside the same transaction, where its
 * long lists are still to be read.
 */
async function withReport<T>(
  req: FastifyRequest,
  key: string,
  q: z.infer<typeof reportQuery>,
  use: (made: Made, meta: { report: Report; a: Ask; title: string; branches: string; madeAt: string }, tx: Tx) => Promise<T>,
): Promise<T> {
  const report = REPORTS.find((r) => r.key === key);
  if (!report) throw new AppError('NOT_FOUND');
  if (!mayOpen(req, report)) throw new AppError('FORBIDDEN');
  const { shopId, user } = req.shop;
  const own = ownBranches(req);
  // Refused also where the report takes no branch: a branch asked for must be one's own.
  if (q.branch !== undefined && !own.includes(q.branch)) throw new AppError('NOT_FOUND');
  const branch = report.choices.includes('branch') ? q.branch : undefined;
  return readShop(shopId, async (tx) => {
    await planWholeShop(tx);
    const { rows } = await tx.execute<{ timezone: string; madeAt: string }>(sql`
      select timezone, to_char(now() at time zone timezone, 'YYYY-MM-DD HH24:MI') as "madeAt" from shop where id = ${shopId}::uuid`);
    const { timezone, madeAt } = rows[0]!;
    const today = todayIn(timezone);
    const to = q.to ?? today;
    const from = q.from ?? `${to.slice(0, 7)}-01`;
    if (from > to) throw new AppError('VALIDATION', 'The first day is after the last day.');
    if ((Date.parse(to) - Date.parse(from)) / 86_400_000 >= MAX_DAYS) throw new AppError('VALIDATION', `Choose at most ${MAX_DAYS} days.`);

    const { rows: all } = await tx.execute<{ id: string; name: string }>(sql`select id, name from branch where shop_id = ${shopId}::uuid order by created_at, id`);
    const chosen = all.filter((b) => (branch === undefined ? own.includes(b.id) : b.id === branch));
    const a: Ask = {
      shopId,
      access: user,
      branchIds: chosen.map((b) => b.id),
      from,
      to,
      month: q.month ?? today.slice(0, 7),
      gstin: q.gstin ?? '',
      use: report.choices.includes('use') ? (q.use ?? 'all') : 'all',
      show: report.choices.includes('show') ? (q.show ?? 'all') : 'all',
      today,
      timezone,
    };
    // A report without a choice of branch or GSTIN is of the whole shop.
    const whole = !(report.choices.includes('branch') || report.choices.includes('gstin')) || chosen.length === all.length;
    const branches = whole ? 'All branches' : chosen.map((b) => b.name).join(', ');
    const made = await report.make(tx, a);
    const title = made.only ? `${report.title} · ${made.only}` : report.title;
    return use(made, { report, a, title, branches, madeAt }, tx);
    // One picture of the shop, so that a bill made meanwhile is in all of the tables and totals or in none.
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

/** The first rows of a table, and how many there are besides. */
async function shown(t: Made['tables'][number]) {
  const rows: Cell[][] = [];
  if (Array.isArray(t.rows)) rows.push(...t.rows.slice(0, SHOWN));
  else {
    for await (const row of t.rows) {
      rows.push(row);
      if (rows.length === SHOWN) break;
    }
  }
  const count = Array.isArray(t.rows) ? t.rows.length : t.count!;
  return { name: t.name, columns: t.columns, rows, total: t.total, note: t.note, more: count - rows.length };
}

export function reportRoutes(app: App): void {
  app.get('/reports/:key/file', { config: { access: 'shop' }, schema: { params: z.object({ key: z.string() }), querystring: reportQuery } }, async (req, reply) => {
    requirePermission(req, 'reports.export');
    const { file, name } = await withReport(req, req.params.key, req.query, async (made, { report, a, title, branches, madeAt }) => {
      const rows = made.tables.reduce((n, t) => n + (Array.isArray(t.rows) ? t.rows.length : t.count!), 0);
      if (rows > FILE_ROWS) throw new AppError('REPORT_TOO_LONG');
      const dated = report.choices.includes('period') ? `${a.from}-to-${a.to}` : report.choices.includes('month') ? a.month : a.today;
      const dates = report.choices.includes('period') ? [`${dmy(a.from)} to ${dmy(a.to)}`] : report.choices.includes('month') ? [`Month ${dmy(a.month)}`] : [];
      // Above each table what the screen says around it.
      const head = [title, ...dates, branches, `Made ${dmy(madeAt.slice(0, 10))} ${madeAt.slice(11)}`, ...made.summary.map((s) => `${s.label}: ${s.value}`)];
      const sheets = made.tables.map((t) => ({ name: t.name, columns: t.columns, rows: t.rows, total: t.total, above: [...head, ...(t.note ? [t.note] : [])] }));
      return { file: await workbook(sheets), name: `${report.key}-${dated}.xlsx` };
    });
    return reply.header('content-type', XLSX).header('content-disposition', `attachment; filename="${name}"`).send(file);
  });

  app.get('/reports', { config: { access: 'shop' }, schema: { response: { 200: reportListResponse } } }, async (req) => {
    const { shopId } = req.shop;
    const allowed = REPORTS.filter((r) => mayOpen(req, r));
    const gstins = await readShop(shopId, async (tx) => {
      const found = new Map<string, string[]>();
      for (const r of allowed) if (r.gstins) found.set(r.key, await r.gstins(tx, shopId, ownBranches(req)));
      return found;
    });
    return {
      reports: allowed
        .filter((r) => gstins.get(r.key)?.length !== 0)
        .map((r) => ({ key: r.key, group: r.group, title: r.title, choices: r.choices, gstins: gstins.get(r.key) })),
    };
  });

  app.get(
    '/reports/:key',
    { config: { access: 'shop' }, schema: { params: z.object({ key: z.string() }), querystring: reportQuery, response: { 200: reportResponse } } },
    async (req) =>
      withReport(req, req.params.key, req.query, async (made, { report, a, title, branches, madeAt }) => {
        const tables = [];
        for (const t of made.tables) tables.push(await shown(t));
        return {
          key: report.key,
          title,
          ...(report.choices.includes('period') ? { from: a.from, to: a.to } : {}),
          ...(report.choices.includes('month') ? { month: a.month } : {}),
          branches,
          madeAt,
          summary: made.summary,
          tables,
        };
      }),
  );
}
