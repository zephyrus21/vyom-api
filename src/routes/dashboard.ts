// One route answers every card, so that each loads and fails by itself. The work is in ../dashboard.ts.
import { z } from 'zod';
import type { App } from '../app.ts';
import { requirePermission } from '../auth/guard.ts';
import { CARD_ANSWERS, type Asked } from '../dashboard.ts';
import { readShop, type Tx } from '../db/client.ts';
import { CARDS, CARD_NEEDS, dashboardQuery, dashboardResponses, type Card } from '../shared/dashboard-schemas.ts';
import { AppError } from '../shared/errors.ts';

export function dashboardRoutes(app: App): void {
  app.get('/dashboard/:card', { config: { access: 'shop' }, schema: { params: z.object({ card: z.string() }), querystring: dashboardQuery } }, async (req) => {
    const card = req.params.card as Card;
    if (!CARDS.includes(card)) throw new AppError('NOT_FOUND');
    requirePermission(req, 'dashboard.view');
    for (const key of CARD_NEEDS[card]) requirePermission(req, key);
    const { shopId, user } = req.shop;
    const { from, to, branch, compare = 'days' } = req.query;
    const mine = [...user.branchIds, ...user.archivedBranchIds];
    if (branch !== undefined && !mine.includes(branch)) throw new AppError('NOT_FOUND');
    const history = branch === undefined ? mine : [branch];
    const now = history.filter((id) => user.branchIds.includes(id));
    const answerOf: (tx: Tx, asked: Asked) => Promise<unknown> = CARD_ANSWERS[card];
    const answer = await readShop(shopId, (tx) => answerOf(tx, { shopId, user, period: { from, to }, compare, history, now }));
    // Parsed here, as the shape depends on the card: nothing outside it leaves.
    return dashboardResponses[card].parse(answer);
  });
}
