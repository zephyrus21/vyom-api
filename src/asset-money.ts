// The money side of assets: buying them, correcting and cancelling that, repairs and service with their cost, and selling.
// What is bought is never part of profit; a repair is, as the expense it is. The state of an asset changes only through
// `move` (assets.ts). The lock order is the request key, the branch, the supplier, the asset rows in id order, the drawer,
// the number counters. The caller has checked the rights.
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { addAssets, checkDetails, lastStep, lockAsset, logAsset, move, reach, tagOf, type Who as AssetWho } from './assets.ts';
import { logActivity } from './audit.ts';
import { nextNumber, numberBranch } from './bill-number.ts';
import { lockDrawers, shopToday } from './cashbook.ts';
import type { Tx } from './db/client.ts';
import { asset, assetFile, assetJob, assetSale, branch, expense, purchase, purchaseAsset, supplier } from './db/schema.ts';
import { createExpense, linesBack, linesOut, partsOf } from './expenses.ts';
import { followDueDate, lockBranch, priceLines, refuseSameBill, settleDebt, writeHistory, type PurchaseRow, type Who } from './purchases.ts';
import { paySupplier } from './supplier-payments.ts';
import { addSupplierEntry, lockSupplier } from './suppliers.ts';
import { assetNo } from './shared/asset-rules.ts';
import { hasPermission } from './shared/permissions.ts';
import type { AssetJobBody, AssetJobPatchBody, AssetSaleUndoBody, AssetSellBody } from './shared/asset-schemas.ts';
import { kindsFor } from './shared/bill-schemas.ts';
import { formatMoney, parseMoney } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
import type { ExpenseBody } from './shared/expense-schemas.ts';
import type { AssetBuyBody, AssetPurchaseBody } from './shared/purchase-schemas.ts';
import { financialYearStart } from './shared/stock-rules.ts';

const refuse = (message: string) => new AppError('VALIDATION', message);
const money = (text: string) => formatMoney(parseMoney(text));
const ofPurchase = (shopId: string, id: string) => and(eq(asset.shopId, shopId), eq(asset.purchaseId, id));
const mine = (shopId: string, id: string) => and(eq(asset.shopId, shopId), eq(asset.id, id));

// Prices of assets are with GST, with no discount or charges beside them.
const owedFor = (lines: { price: string; howMany: number; gstRate: string }[], costWithGst: boolean) =>
  priceLines(
    lines.map((l) => ({ price: l.price, qty: BigInt(l.howMany) * 1000n, gstRate: l.gstRate })),
    { pricesWithGst: true, costWithGst, discount: '0', charges: '0', typedTotal: null },
  ).owed;

// ─── Buying ────────────────────────────────────────────────────────────────

/** The purchase, its lines, the assets, what is owed and, with `pay`, the payment. */
export async function buyAssets(tx: Tx, who: Who, b: AssetBuyBody) {
  const numbering = await lockBranch(tx, who);
  const today = await shopToday(tx, who.shopId);
  if (b.billDate > today) throw refuse("The bill date can't be in the future.");
  for (const a of b.assets) await checkDetails(tx, who.shopId, a);

  const supplierId = b.supplierId ?? (await tx.insert(supplier).values({ shopId: who.shopId, ...b.newSupplier! }).returning({ id: supplier.id }))[0]!.id;
  const s = await lockSupplier(tx, who.shopId, supplierId);
  if (s.archivedAt !== null) throw refuse('This supplier is put away. Take them back first.');
  if (b.billNo !== '' && !b.sameBillAnyway) await refuseSameBill(tx, who, s.id, b.billNo, b.billDate, null, 'assets');

  const [here] = await tx.select().from(branch).where(and(eq(branch.shopId, who.shopId), eq(branch.id, who.branchId)));
  const costWithGst = !kindsFor(here!).includes('gst');
  const owed = owedFor(b.assets, costWithGst);
  if (b.pay?.parts.some((p) => p.way === 'cash')) await lockDrawers(tx, who.shopId, [who.branchId]);
  const number = await nextNumber(tx, numbering, 'purchase', today);
  const [made] = await tx
    .insert(purchase)
    .values({
      shopId: who.shopId,
      branchId: who.branchId,
      number,
      kind: 'assets',
      supplierId: s.id,
      billNo: b.billNo,
      billState: b.billState,
      billDate: b.billDate,
      dueDate: followDueDate(b.dueDate, { dueDate: null, billDate: b.billDate }, b.billDate, null, s.daysToPay),
      pricesWithGst: true,
      costWithGst,
      actor: who.actor.id,
      actorName: who.actor.name,
    })
    .returning({ id: purchase.id });
  const id = made!.id;
  await tx.insert(purchaseAsset).values(
    b.assets.map((a, i) => ({ shopId: who.shopId, purchaseId: id, lineNo: i + 1, name: a.name, howMany: a.howMany, price: a.price, gstRate: a.gstRate })),
  );
  const assets = await addAssets(
    tx,
    who.shopId,
    b.assets.flatMap(({ price: _, gstRate: _rate, howMany, ...fields }, i) =>
      Array.from({ length: howMany }, () => ({ ...fields, branchId: who.branchId, boughtOn: b.billDate, purchaseId: id, lineNo: i + 1 })),
    ),
  );
  if (owed > 0n) {
    await addSupplierEntry(tx, { shopId: who.shopId, supplierId: s.id, branchId: who.branchId, actor: { id: who.actor.id, name: who.actor.name }, onDate: today, kind: 'purchase', purchaseId: id, amount: owed });
  }
  await logActivity(tx, { shopId: who.shopId, branchId: who.branchId, actor: who.actor.id, type: 'purchase', notes: `Recorded purchase ${number} from ${s.name}.` });
  const [first, last] = [assetNo(assets[0]!.no), assetNo(assets.at(-1)!.no)];
  await logAsset(tx, who, who.branchId, `Added ${assets.length === 1 ? `${first} ${b.assets[0]!.name}` : `${first} to ${last}`} to the assets, bought with purchase ${number}.`);
  const paymentId = b.pay ? await paySupplier(tx, who, { supplierId: s.id, picks: [id], note: '', pay: b.pay }) : undefined;
  return { purchaseId: id, number, assets, paymentId };
}

/** Bill number and state, dates, price and GST of each line. `p` is the purchase's row, locked. No change writes nothing. */
export async function correctAssetPurchase(tx: Tx, who: Who, p: PurchaseRow, b: Omit<AssetPurchaseBody, 'requestKey'>): Promise<void> {
  if (b.version !== p.version) throw new AppError('PURCHASE_CHANGED');
  await lockBranch(tx, who);
  const today = await shopToday(tx, who.shopId);
  if (b.billDate > today) throw refuse("The bill date can't be in the future.");
  const onLine = (n: number) => and(eq(purchaseAsset.shopId, who.shopId), eq(purchaseAsset.purchaseId, p.id), eq(purchaseAsset.lineNo, n));
  const stored = await tx
    .select()
    .from(purchaseAsset)
    .where(and(eq(purchaseAsset.shopId, who.shopId), eq(purchaseAsset.purchaseId, p.id)))
    .orderBy(asc(purchaseAsset.lineNo));
  const next = stored.map((l) => {
    const sent = b.lines.find((x) => x.lineNo === l.lineNo);
    if (!sent || b.lines.length !== stored.length) throw refuse('Send every line of the purchase. Reload and try again.');
    return { ...l, price: money(sent.price), gstRate: money(sent.gstRate) };
  });
  const owed = owedFor(next, p.costWithGst);
  const s = await lockSupplier(tx, who.shopId, p.supplierId!);
  const another = b.billNo.toLowerCase() !== p.billNo.toLowerCase() || financialYearStart(b.billDate) !== financialYearStart(p.billDate);
  if (another && b.billNo !== '' && !b.sameBillAnyway) await refuseSameBill(tx, who, s.id, b.billNo, b.billDate, p.id, 'assets');
  const header = { billNo: b.billNo, billState: b.billState, billDate: b.billDate, dueDate: followDueDate(b.dueDate, p, b.billDate, s.daysToPay, s.daysToPay) };

  const history: { line?: number; field: string; old: unknown; new: unknown }[] = [];
  for (const [i, l] of next.entries()) {
    for (const field of ['price', 'gstRate'] as const) {
      const old = money(stored[i]![field]);
      if (old !== l[field]) history.push({ line: l.lineNo, field, old, new: l[field] });
    }
  }
  for (const field of ['billNo', 'billState', 'billDate', 'dueDate'] as const) {
    if (p[field] !== header[field]) history.push({ field, old: p[field], new: header[field] });
  }
  if (history.length === 0) return;

  await tx.update(purchase).set({ ...header, version: p.version + 1 }).where(and(eq(purchase.shopId, who.shopId), eq(purchase.id, p.id)));
  for (const l of next) await tx.update(purchaseAsset).set({ price: l.price, gstRate: l.gstRate }).where(onLine(l.lineNo));
  if (b.billDate !== p.billDate) {
    // The day it was bought follows, where nobody typed another.
    const theirs = and(ofPurchase(who.shopId, p.id), eq(asset.boughtOn, p.billDate));
    await tx.select({ id: asset.id }).from(asset).where(theirs).orderBy(asc(asset.id)).for('update');
    await tx.update(asset).set({ boughtOn: b.billDate, version: sql`${asset.version} + 1` }).where(theirs);
  }
  await settleDebt(tx, who, p.id, s.id, owed, today);
  await writeHistory(tx, who, p, history, `Changed purchase ${p.number}.`);
}

/**
 * The debt goes; payments stay, as an advance. An asset with nothing to it is deleted, any other is gone ('cancelled').
 * Refused while one is with a person or away for repair, or was sold.
 */
export async function cancelAssetPurchase(tx: Tx, who: Who, p: PurchaseRow, b: { version: number; reason: string }): Promise<void> {
  if (b.version !== p.version) throw new AppError('PURCHASE_CHANGED');
  await lockBranch(tx, who);
  await lockSupplier(tx, who.shopId, p.supplierId!);
  const assets = await tx.select().from(asset).where(ofPurchase(who.shopId, p.id)).orderBy(asc(asset.id)).for('update');
  const today = await shopToday(tx, who.shopId);
  const named = hasPermission(who.actor, 'assets.view');
  for (const a of assets) {
    if (!reach(who.actor).includes(a.branchId)) throw refuse("One of its assets is now in a branch you don't work in. Ask the owner.");
    const last = await lastStep(tx, who.shopId, a.id);
    const which = named ? tagOf(a) : assetNo(a.no);
    if (a.state === 'person') throw refuse(`${which} is with a person. Take it back first.`);
    if (a.state === 'repair') throw refuse(`${which} is away for repair. Bring it back first.`);
    if (a.state === 'gone' && last?.why === 'sold') throw refuse(`${which} was sold. Undo the sale first.`);
    const [job] = await tx.select({ id: assetJob.id }).from(assetJob).where(and(eq(assetJob.shopId, who.shopId), eq(assetJob.assetId, a.id))).limit(1);
    const [file] = await tx.select({ no: assetFile.no }).from(assetFile).where(and(eq(assetFile.shopId, who.shopId), eq(assetFile.assetId, a.id))).limit(1);
    if (!last && !job && !file) {
      await tx.delete(asset).where(mine(who.shopId, a.id));
      await logAsset(tx, who, a.branchId, `Deleted ${tagOf(a)} from the assets: its purchase was cancelled.`);
    } else if (a.state !== 'gone') {
      await move(tx, who, a.id, { version: a.version, to: 'gone', onDay: today, note: '', why: 'cancelled' });
    }
  }
  await tx.update(purchase).set({ state: 'cancelled', reason: b.reason, version: p.version + 1 }).where(and(eq(purchase.shopId, who.shopId), eq(purchase.id, p.id)));
  await settleDebt(tx, who, p.id, p.supplierId!, 0n, today);
  await writeHistory(tx, who, p, [{ field: 'cancelled', old: null, new: b.reason }], `Cancelled purchase ${p.number}.`);
}

// What moves money or records a cost is done in the branch the asset is in, so that both are that branch's figures.
async function checkItsBranch(tx: Tx, who: Who, a: { branchId: string }): Promise<void> {
  if (a.branchId === who.branchId) return;
  const [b] = await tx.select({ name: branch.name }).from(branch).where(and(eq(branch.shopId, who.shopId), eq(branch.id, a.branchId)));
  // One within reach that isn't worked in is archived (lockAsset refused the rest).
  throw refuse(who.actor.branchIds.includes(a.branchId) ? `It is in ${b!.name}. Switch to that branch to do this.` : `It is in ${b!.name}, which is archived.`);
}

// ─── Repairs, service and contracts ────────────────────────────────────────

/** `months` later, on the same day of the month or its last one. */
function monthsLater(day: string, months: number): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))).toISOString().slice(0, 10);
}

async function checkJobDays(tx: Tx, shopId: string, sentOn: string, backOn?: string): Promise<void> {
  const today = await shopToday(tx, shopId);
  if (sentOn > today || (backOn && backOn > today)) throw refuse("The day can't be in the future.");
  if (backOn && backOn < sentOn) throw refuse("It can't be back before it was sent.");
}

// What a finished job says of the asset besides: its next service and its condition.
async function after(tx: Tx, shopId: string, id: string, kind: string, backOn: string | undefined, b: Pick<AssetJobBody, 'nextService' | 'condition'>): Promise<void> {
  const [a] = await tx.select({ serviceMonths: asset.serviceMonths, nextService: asset.nextService }).from(asset).where(mine(shopId, id));
  // Worked out from the interval it only moves forward, as a service can be recorded late. One typed always counts.
  const due = kind === 'service' && backOn && a!.serviceMonths ? monthsLater(backOn, a!.serviceMonths) : undefined;
  const nextService = b.nextService !== undefined ? b.nextService : due && (!a!.nextService || due > a!.nextService) ? due : undefined;
  if (nextService === undefined && !b.condition) return;
  await tx
    .update(asset)
    .set({ ...(nextService !== undefined && { nextService }), ...(b.condition && { condition: b.condition }), version: sql`${asset.version} + 1` })
    .where(mine(shopId, id));
}

const cost = (tx: Tx, who: Who, assetId: string, assetJobId: string, b: ExpenseBody) => createExpense(tx, who, b, { assetId, assetJobId });

/** Records a repair, service or contract, with its cost if it is known. A repair takes the asset to 'repair' and back. */
export async function addJob(tx: Tx, who: Who, assetId: string, b: Omit<AssetJobBody, 'requestKey'>): Promise<{ jobId: string; expenseId?: string }> {
  await lockBranch(tx, who);
  const a = await lockAsset(tx, who, assetId);
  await checkItsBranch(tx, who, a);
  if (a.state === 'gone') throw refuse("It is gone, so nothing more can be recorded for it.");
  await checkJobDays(tx, who.shopId, b.sentOn, b.backOn);
  const repair = b.kind === 'repair';
  if (repair && a.state === 'repair') {
    const [open] = await tx
      .select({ id: assetJob.id })
      .from(assetJob)
      .where(and(eq(assetJob.shopId, who.shopId), eq(assetJob.assetId, assetId), eq(assetJob.kind, 'repair'), sql`${assetJob.backOn} is null`));
    if (open) throw refuse("It is away at a repair already. Record it back first.");
  }
  const { kind, sentOn, backOn, doneBy, problem, done } = b;
  const [job] = await tx
    .insert(assetJob)
    .values({ shopId: who.shopId, assetId, kind, sentOn, backOn, doneBy, problem, done, actor: who.actor.id, actorName: who.actor.name })
    .returning({ id: assetJob.id });
  let version = a.version;
  if (repair && a.state !== 'repair') {
    await move(tx, who, assetId, { version, to: 'repair', onDay: sentOn, condition: backOn ? undefined : b.condition, note: '' });
    version++;
  }
  if (repair && backOn) await move(tx, who, assetId, { version, to: 'shop', onDay: backOn, condition: b.condition, note: '' });
  await after(tx, who.shopId, assetId, kind, backOn, repair ? { nextService: b.nextService } : b);
  await logAsset(tx, who, a.branchId, `Recorded a ${kind} of ${tagOf(a)}.`);
  if (!b.expense) return { jobId: job!.id };
  return { jobId: job!.id, expenseId: await cost(tx, who, assetId, job!.id, b.expense) };
}

// The job and its asset, the asset locked and the job read under that lock.
async function lockJob(tx: Tx, who: AssetWho, id: string) {
  const byId = () => tx.select().from(assetJob).where(and(eq(assetJob.shopId, who.shopId), eq(assetJob.id, id)));
  const [seen] = await byId();
  if (!seen) throw new AppError('NOT_FOUND');
  const a = await lockAsset(tx, who, seen.assetId);
  return { a, job: (await byId())[0]! };
}

/** Brings a job back, or changes what was done and the next service. A day back, once recorded, stays. */
export async function changeJob(tx: Tx, who: AssetWho, id: string, b: Omit<AssetJobPatchBody, 'requestKey'>): Promise<void> {
  const { a, job } = await lockJob(tx, who, id);
  if (b.backOn && job.backOn && b.backOn !== job.backOn) throw refuse('The day it came back is recorded already.');
  const back = job.backOn === null ? b.backOn : undefined;
  if (back) await checkJobDays(tx, who.shopId, job.sentOn, back);
  await tx
    .update(assetJob)
    .set({ backOn: back ?? job.backOn, done: b.done ?? job.done })
    .where(and(eq(assetJob.shopId, who.shopId), eq(assetJob.id, id)));
  const moves = back !== undefined && job.kind === 'repair' && a.state === 'repair';
  if (moves) await move(tx, who, a.id, { version: a.version, to: 'shop', onDay: back, condition: b.condition, note: '' });
  await after(tx, who.shopId, a.id, job.kind, back, moves ? { nextService: b.nextService } : b);
  await logAsset(tx, who, a.branchId, `Changed the ${job.kind} of ${tagOf(a)}.`);
}

/** The cost of a job, later. One that waits or is paid at a time. */
export async function addJobExpense(tx: Tx, who: Who, id: string, b: ExpenseBody): Promise<{ jobId: string; expenseId: string }> {
  await lockBranch(tx, who);
  const { a, job } = await lockJob(tx, who, id);
  await checkItsBranch(tx, who, a);
  const [has] = await tx
    .select({ id: expense.id })
    .from(expense)
    .where(and(eq(expense.shopId, who.shopId), eq(expense.assetJobId, job.id), inArray(expense.state, ['waiting', 'paid'])));
  if (has) throw refuse('Its cost is recorded already.');
  return { jobId: job.id, expenseId: await cost(tx, who, a.id, job.id, b) };
}

// ─── Selling ───────────────────────────────────────────────────────────────

/** The sale, its cash book line and the step to gone ('sold'), into the drawer or account of the branch acted in. */
export async function sellAsset(tx: Tx, who: Who, id: string, b: Omit<AssetSellBody, 'requestKey'>): Promise<{ saleId: string }> {
  await lockBranch(tx, who);
  const a = await lockAsset(tx, who, id);
  await checkItsBranch(tx, who, a);
  if (a.version !== b.version) throw new AppError('ASSET_CHANGED');
  if (a.state === 'person') throw refuse('Someone has it. Take it back before selling it.');
  const pay = { date: b.onDay, parts: [{ way: b.way, accountId: b.way === 'cash' ? null : b.accountId, amount: b.amount }], cash: b.cash, lastCountAt: b.lastCountAt };
  const [part] = await partsOf(tx, who, pay, b.amount, await shopToday(tx, who.shopId));
  await move(tx, who, id, { version: b.version, to: 'gone', onDay: b.onDay, note: '', why: 'sold' });
  const [sale] = await tx
    .insert(assetSale)
    .values({
      shopId: who.shopId, assetId: id, branchId: who.branchId, onDay: b.onDay, amount: b.amount, way: b.way, accountId: part!.accountId, buyer: b.buyer,
      actor: who.actor.id, actorName: who.actor.name,
    })
    .returning({ id: assetSale.id });
  if (await linesOut(tx, who, [part!], pay, 'asset_sold', { assetSaleId: sale!.id })) {
    await logAsset(tx, who, a.branchId, `Recorded the sale of ${tagOf(a)} as cash from before the last count.`);
  }
  return { saleId: sale!.id };
}

/** Takes a sale back: the money goes out again and the asset is in the shop. Answers where the money went from. */
export async function undoSale(tx: Tx, from: Who, id: string, b: Omit<AssetSaleUndoBody, 'requestKey'>) {
  const [s] = await tx.select().from(assetSale).where(and(eq(assetSale.shopId, from.shopId), eq(assetSale.id, id))).for('no key update');
  if (!s || (s.branchId !== from.branchId && !from.actor.archivedBranchIds.includes(s.branchId))) throw new AppError('NOT_FOUND');
  if (s.undoneAt !== null) throw refuse('This sale was already undone. Reload the page to see it.');
  const who = { ...from, branchId: s.branchId };
  await numberBranch(tx, who.shopId, who.branchId); // the branch before the asset
  const a = await lockAsset(tx, who, s.assetId);
  await tx.update(assetSale).set({ undoneAt: sql`now()`, undoneReason: b.reason }).where(and(eq(assetSale.shopId, who.shopId), eq(assetSale.id, id)));
  await move(tx, who, a.id, { version: a.version, to: 'shop', onDay: await shopToday(tx, who.shopId), note: '' });
  const part = { way: s.way, accountId: s.accountId, amount: s.amount };
  if (await linesBack(tx, who, [part], b.cashBack, 'asset_sold_undone', { assetSaleId: id })) {
    await logAsset(tx, who, a.branchId, `Undid the sale of ${tagOf(a)}. Its cash was entered wrong.`);
  }
  return { branchId: s.branchId, parts: [part] };
}
