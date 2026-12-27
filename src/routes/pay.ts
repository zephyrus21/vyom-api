// Pay: the month, what can be confirmed next, payslips and their differences (payslips.ts), payments, advances and
// letting go (staff-payments.ts).
import { and, eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { App } from '../app.ts';
import { checkBranch, requirePermission } from '../auth/guard.ts';
import { branchWrite, shopWrite } from '../auth/shop-write.ts';
import { withShop, type Tx } from '../db/client.ts';
import { person, staffPayment } from '../db/schema.ts';
import { paidBelowZero, type Who as BranchWho } from '../expenses.ts';
import { confirmPayslip, nextPayOf, payMonth, payslipOf, settleDifference, undoPayslip, undoSettled, type Who } from '../payslips.ts';
import { inReach } from '../people.ts';
import { once } from '../request-key.ts';
import { AppError } from '../shared/errors.ts';
import { letAdvanceGo, payPerson, staffPaymentOf, undoLetGo, undoStaffPayment, type StaffPaymentKind } from '../staff-payments.ts';
import { hasPermission } from '../shared/permissions.ts';
import {
  payDifferenceBody,
  payDifferenceResponse,
  payMonthQuery,
  payMonthResponse,
  payNextQuery,
  payNextResponse,
  payslipBody,
  payslipConfirmResponse,
  letGoBody,
  letGoResponse,
  staffPaymentAnswer,
  staffPaymentBody,
  staffPaymentDetail,
  staffPaymentUndoBody,
  payslipResponse,
  payslipUndoBody,
} from '../shared/staff-schemas.ts';
import { productIdParam as idParam } from './products.ts';

const params = z.object({ id: z.string() });

// Writing pay needs both rights.
function payWrite<T>(req: FastifyRequest, fn: (tx: Tx, who: Who) => Promise<T>): Promise<T> {
  requirePermission(req, 'salary.view');
  const { shopId } = req.shop;
  return shopWrite(req, 'salary.edit', async (tx, actor) => {
    if (!hasPermission(actor, 'salary.view')) throw new AppError('FORBIDDEN');
    return fn(tx, { shopId, actor });
  });
}

const CLOSED = 'This branch is closed. Ask the owner to do this, or to open the branch.';

// A repeat of the same request is answered without doing it again. Only the id is kept.
function keyedPayment(req: FastifyRequest, right: 'salary.pay' | 'advance.approve', requestKey: string, write: (tx: Tx, who: BranchWho) => Promise<string>) {
  const { shopId } = req.shop;
  return branchWrite(
    req,
    right,
    async (tx, actor, branchId) => {
      const who = { shopId, branchId, actor };
      const scope = `${req.method} ${req.routeOptions.url} ${actor.id} ${branchId} ${(req.params as { id: string }).id}`;
      const { id } = await once(tx, shopId, requestKey, scope, async () => ({ id: await write(tx, who) }));
      const made = await staffPaymentOf(tx, shopId, actor, id);
      return { ...made, belowZero: await paidBelowZero(tx, who, made) };
    },
    { closedMessage: CLOSED },
  );
}

// The right that lets one in at the door; the rest is checked with the payment (staff-payments.ts).
const rightOf = (kind: string) => (kind === 'pay' ? 'salary.pay' : 'advance.approve');

export function payRoutes(app: App): void {
  app.get('/pay', { config: { access: 'shop' }, schema: { querystring: payMonthQuery, response: { 200: payMonthResponse } } }, async (req) => {
    requirePermission(req, 'salary.view');
    const { shopId, user } = req.shop;
    return withShop(shopId, (tx) => payMonth(tx, shopId, user, req.query.month));
  });

  app.get('/pay/people/:id/next', { config: { access: 'shop' }, schema: { params, querystring: payNextQuery, response: { 200: payNextResponse } } }, async (req) => {
    requirePermission(req, 'salary.view');
    const id = idParam(req.params.id);
    const { shopId, user } = req.shop;
    return withShop(shopId, async (tx) => {
      const [p] = await tx.select().from(person).where(and(eq(person.shopId, shopId), eq(person.id, id)));
      if (!p || !inReach(user, p)) throw new AppError('NOT_FOUND');
      return nextPayOf(tx, shopId, id, req.query.to);
    });
  });

  app.post(
    '/pay/people/:id/payslips',
    { config: { access: 'shop' }, schema: { params, body: payslipBody, response: { 201: payslipConfirmResponse } } },
    async (req, reply) => {
      const id = idParam(req.params.id);
      const confirm = async (tx: Tx, who: Who & { branchId?: string }) => {
        // Only the ids are kept, so a repeat answers the payslip as it is now.
        const ids = await once(tx, who.shopId, req.body.requestKey, `POST /pay/people/:id/payslips ${who.actor.id} ${id}`, () =>
          confirmPayslip(tx, who, id, req.body),
        );
        const slip = await payslipOf(tx, who.shopId, who.actor, ids.id);
        if (!ids.paymentId) return slip;
        const paid = await staffPaymentOf(tx, who.shopId, who.actor, ids.paymentId);
        const belowZero = await paidBelowZero(tx, { ...who, branchId: paid.branchId }, paid);
        return { ...slip, payment: { id: paid.id, number: paid.number, belowZero } };
      };
      if (!req.body.pay) return reply.code(201).send(await payWrite(req, confirm));
      // Paying with it is money out of the branch acted in, so it needs the header the payment routes need.
      requirePermission(req, 'salary.view');
      requirePermission(req, 'salary.edit');
      checkBranch(req);
      const { shopId } = req.shop;
      const made = await branchWrite(
        req,
        'salary.pay',
        async (tx, actor, branchId) => {
          if (!hasPermission(actor, 'salary.view') || !hasPermission(actor, 'salary.edit')) throw new AppError('FORBIDDEN');
          return confirm(tx, { shopId, actor, branchId });
        },
        { closedMessage: CLOSED },
      );
      return reply.code(201).send(made);
    },
  );

  app.get('/pay/payslips/:id', { config: { access: 'shop' }, schema: { params, response: { 200: payslipResponse } } }, async (req) => {
    requirePermission(req, 'salary.view');
    const id = idParam(req.params.id);
    const { shopId, user } = req.shop;
    return withShop(shopId, (tx) => payslipOf(tx, shopId, user, id));
  });

  app.post('/pay/payslips/:id/undo', { config: { access: 'shop' }, schema: { params, body: payslipUndoBody, response: { 200: payslipResponse } } }, async (req) => {
    const id = idParam(req.params.id);
    const { requestKey, reason } = req.body;
    return payWrite(req, async (tx, who) => {
      await once(tx, who.shopId, requestKey, `POST /pay/payslips/:id/undo ${who.actor.id} ${id}`, () => undoPayslip(tx, who, id, reason));
      return payslipOf(tx, who.shopId, who.actor, id);
    });
  });

  app.post(
    '/pay/payslips/:id/difference',
    { config: { access: 'shop' }, schema: { params, body: payDifferenceBody, response: { 201: payDifferenceResponse } } },
    async (req, reply) => {
      const id = idParam(req.params.id);
      const { requestKey, ...body } = req.body;
      const made = await payWrite(req, (tx, who) =>
        once(tx, who.shopId, requestKey, `POST /pay/payslips/:id/difference ${who.actor.id} ${id}`, async () => ({
          settledId: await settleDifference(tx, who, id, body),
        })),
      );
      return reply.code(201).send(made);
    },
  );

  app.post('/pay/settled/:id/undo', { config: { access: 'shop' }, schema: { params, body: payslipUndoBody, response: { 200: payslipResponse } } }, async (req) => {
    const id = idParam(req.params.id);
    const { requestKey, reason } = req.body;
    return payWrite(req, async (tx, who) => {
      const slip = await once(tx, who.shopId, requestKey, `POST /pay/settled/:id/undo ${who.actor.id} ${id}`, async () => ({
        id: await undoSettled(tx, who, id, reason),
      }));
      return payslipOf(tx, who.shopId, who.actor, slip.id);
    });
  });

  app.post(
    '/pay/people/:id/payments',
    { config: { access: 'shop', branch: true }, schema: { params, body: staffPaymentBody, response: { 201: staffPaymentAnswer } } },
    async (req, reply) => {
      const personId = idParam(req.params.id);
      const { requestKey, kind, note, ...pay } = req.body;
      const made = await keyedPayment(req, rightOf(kind), requestKey, (tx, who) => payPerson(tx, who, { personId, kind, note, pay }));
      return reply.code(201).send(made);
    },
  );

  app.get('/pay/payments/:id', { config: { access: 'shop' }, schema: { params, response: { 200: staffPaymentDetail } } }, async (req) => {
    if (!hasPermission(req.shop.user, 'advance.view')) requirePermission(req, 'salary.view');
    const id = idParam(req.params.id);
    const { shopId, user } = req.shop;
    return withShop(shopId, (tx) => staffPaymentOf(tx, shopId, user, id));
  });

  app.post(
    '/pay/payments/:id/undo',
    { config: { access: 'shop', branch: true }, schema: { params, body: staffPaymentUndoBody, response: { 200: staffPaymentAnswer } } },
    async (req) => {
      const id = idParam(req.params.id);
      const { requestKey, ...body } = req.body;
      const { shopId, user } = req.shop;
      // Which right lets one in depends on the kind, which never changes.
      const [found] = await withShop(shopId, (tx) =>
        tx.select({ kind: staffPayment.kind }).from(staffPayment).where(and(eq(staffPayment.shopId, shopId), eq(staffPayment.id, id))),
      );
      if (!found) {
        if (!hasPermission(user, 'salary.pay')) requirePermission(req, 'advance.approve');
        throw new AppError('NOT_FOUND');
      }
      return keyedPayment(req, rightOf(found.kind as StaffPaymentKind), requestKey, async (tx, who) => {
        await undoStaffPayment(tx, who, id, body);
        return id;
      });
    },
  );

  app.post(
    '/pay/people/:id/let-go',
    { config: { access: 'shop' }, schema: { params, body: letGoBody, response: { 201: letGoResponse } } },
    async (req, reply) => {
      const personId = idParam(req.params.id);
      const { requestKey, ...body } = req.body;
      const made = await payWrite(req, (tx, who) =>
        once(tx, who.shopId, requestKey, `POST /pay/people/:id/let-go ${who.actor.id} ${personId}`, async () => ({
          id: await letAdvanceGo(tx, who, personId, body),
        })),
      );
      return reply.code(201).send(made);
    },
  );

  app.post('/pay/entries/:id/undo', { config: { access: 'shop' }, schema: { params, body: payslipUndoBody } }, async (req, reply) => {
    const id = idParam(req.params.id);
    const { requestKey, reason } = req.body;
    await payWrite(req, (tx, who) =>
      once(tx, who.shopId, requestKey, `POST /pay/entries/:id/undo ${who.actor.id} ${id}`, async () => {
        await undoLetGo(tx, who, id, reason);
        return {};
      }),
    );
    return reply.code(204).send();
  });
}
