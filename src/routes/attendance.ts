// Attendance. The work is in attendance.ts. The branch is the one the user is working in; marking works while it is closed.
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { App } from '../app.ts';
import { dayOf, fillDay, monthOfBranch, monthOfPerson, othersOn, saveMarks } from '../attendance.ts';
import { requirePermission } from '../auth/guard.ts';
import { branchWrite } from '../auth/shop-write.ts';
import { shopToday } from '../cashbook.ts';
import { withShop } from '../db/client.ts';
import { person } from '../db/schema.ts';
import { inReach } from '../people.ts';
import {
  attendanceDayQuery,
  attendanceDayResponse,
  attendanceFillBody,
  attendanceFillResponse,
  attendanceMonthQuery,
  attendanceMonthResponse,
  attendanceOthersQuery,
  attendanceOthersResponse,
  attendancePersonResponse,
  attendancePutBody,
} from '../shared/attendance-schemas.ts';
import { AppError } from '../shared/errors.ts';
import { productIdParam as idParam } from './products.ts';

const inBranch = { access: 'shop', branch: true } as const;
const closedToo = { allowClosed: true };

export function attendanceRoutes(app: App): void {
  app.get(
    '/attendance/day',
    { config: inBranch, schema: { querystring: attendanceDayQuery, response: { 200: attendanceDayResponse } } },
    async (req) => {
      requirePermission(req, 'attendance.view');
      const { shopId } = req.shop;
      const here = req.branchId;
      return withShop(shopId, async (tx) => dayOf(tx, shopId, here, req.query.date ?? (await shopToday(tx, shopId))));
    },
  );

  // Answers the day as it is now, so the screen needs no second request.
  app.put(
    '/attendance/day',
    { config: inBranch, schema: { body: attendancePutBody, response: { 200: attendanceDayResponse } } },
    async (req) => {
      requirePermission(req, 'attendance.view');
      const { shopId, user } = req.shop;
      return branchWrite(
        req,
        'attendance.edit',
        async (tx, actor, branchId) => {
          await saveMarks(tx, { shopId, branchId, actor: { ...actor, name: user.name } }, await shopToday(tx, shopId), req.body);
          return dayOf(tx, shopId, branchId, req.body.date);
        },
        closedToo,
      );
    },
  );

  app.post(
    '/attendance/fill',
    { config: inBranch, schema: { body: attendanceFillBody, response: { 200: attendanceFillResponse } } },
    async (req) => {
      requirePermission(req, 'attendance.view');
      const { shopId, user } = req.shop;
      return branchWrite(
        req,
        'attendance.edit',
        async (tx, actor, branchId) => {
          const who = { shopId, branchId, actor: { ...actor, name: user.name } };
          return { marked: await fillDay(tx, who, await shopToday(tx, shopId), req.body.date, req.body.mark) };
        },
        closedToo,
      );
    },
  );

  app.get(
    '/attendance/month',
    { config: inBranch, schema: { querystring: attendanceMonthQuery, response: { 200: attendanceMonthResponse } } },
    async (req) => {
      requirePermission(req, 'attendance.view');
      const { shopId } = req.shop;
      const here = req.branchId;
      return withShop(shopId, (tx) => monthOfBranch(tx, shopId, here, req.query.month));
    },
  );

  app.get(
    '/attendance/person/:id',
    { config: { access: 'shop' }, schema: { params: z.object({ id: z.string() }), querystring: attendanceMonthQuery, response: { 200: attendancePersonResponse } } },
    async (req) => {
      requirePermission(req, 'attendance.view');
      const id = idParam(req.params.id);
      const { shopId, user } = req.shop;
      return withShop(shopId, async (tx) => {
        const [p] = await tx.select().from(person).where(and(eq(person.shopId, shopId), eq(person.id, id)));
        if (!p || !inReach(user, p)) throw new AppError('NOT_FOUND');
        return monthOfPerson(tx, shopId, p, req.query.month);
      });
    },
  );

  app.get(
    '/attendance/others',
    { config: inBranch, schema: { querystring: attendanceOthersQuery, response: { 200: attendanceOthersResponse } } },
    async (req) => {
      requirePermission(req, 'attendance.edit');
      const { shopId } = req.shop;
      const here = req.branchId;
      return withShop(shopId, async (tx) => ({ people: await othersOn(tx, shopId, here, req.query.date ?? (await shopToday(tx, shopId)), req.query.search) }));
    },
  );
}
