// The figures of profit; the periods they are compared over, and an expense spread over months. Days are 'YYYY-MM-DD', months 'YYYY-MM'.
export type Period = { from: string; to: string };

/** Money in paise; `qty` in base quantity (pieces for a product with packs). Profit on goods = knownSales - cost. */
export type Goods = { sales: bigint; knownSales: bigint; cost: bigint; unknownSales: bigint; notFinal: bigint; qty: string };

/**
 * What the shop really earned. Losses, expenses, charges and staff pay are what comes off; a gain among them is below
 * zero. `notCounted` is what stock taken out for other reasons was worth: shown, not taken off.
 */
export type Earned = {
  goods: Goods;
  losses: { stock: bigint; letGo: bigint; cash: bigint; suppliers: bigint; advances: bigint };
  used: bigint; // used in the shop, less what was put back
  expenses: { categoryId: string; name: string; amount: bigint }[];
  charges: bigint;
  staff: bigint;
  otherIncome: bigint;
  earned: bigint;
  notCounted: bigint;
  // Named beside `earned`, never part of it: what was bought (by bill date) and sold (less undone sales). Shown with items.cost only.
  assetsBought: bigint;
  assetsSold: bigint;
  open: { monthOver: boolean; unpaidPeople: number; waitingExpenses: number; lossesWithoutCost: number; usedWithoutCost: number };
};

// A quantity with up to three decimals and a sign, in thousandths and back.
const thousandths = (text: string) => {
  const [whole, part = ""] = text.replace("-", "").split(".");
  const n = BigInt(whole!) * 1000n + BigInt(part.padEnd(3, "0"));
  return text.startsWith("-") ? -n : n;
};
const quantity = (n: bigint) => {
  const size = n < 0n ? -n : n;
  const part = String(size % 1000n).padStart(3, "0").replace(/0+$/, "");
  return `${n < 0n ? "-" : ""}${size / 1000n}${part && `.${part}`}`;
};

/**
 * Several added together, for a year or a shop. Over several months `unpaidPeople` and `waitingExpenses` count each
 * once for every month.
 */
export function addEarned(list: Earned[]): Earned {
  const sum = (of: (e: Earned) => bigint) => list.reduce((n, e) => n + of(e), 0n);
  const count = (of: (e: Earned) => number) => list.reduce((n, e) => n + of(e), 0);
  const categories = new Map<string, Earned["expenses"][number]>();
  for (const x of list.flatMap((e) => e.expenses)) {
    categories.set(x.categoryId, { ...x, amount: (categories.get(x.categoryId)?.amount ?? 0n) + x.amount });
  }
  return {
    goods: {
      sales: sum((e) => e.goods.sales),
      knownSales: sum((e) => e.goods.knownSales),
      cost: sum((e) => e.goods.cost),
      unknownSales: sum((e) => e.goods.unknownSales),
      notFinal: sum((e) => e.goods.notFinal),
      qty: quantity(sum((e) => thousandths(e.goods.qty))),
    },
    losses: {
      stock: sum((e) => e.losses.stock),
      letGo: sum((e) => e.losses.letGo),
      cash: sum((e) => e.losses.cash),
      suppliers: sum((e) => e.losses.suppliers),
      advances: sum((e) => e.losses.advances),
    },
    used: sum((e) => e.used),
    expenses: [...categories.values()].sort((a, b) => a.name.localeCompare(b.name)),
    charges: sum((e) => e.charges),
    staff: sum((e) => e.staff),
    otherIncome: sum((e) => e.otherIncome),
    earned: sum((e) => e.earned),
    notCounted: sum((e) => e.notCounted),
    assetsBought: sum((e) => e.assetsBought),
    assetsSold: sum((e) => e.assetsSold),
    open: {
      monthOver: list.every((e) => e.open.monthOver),
      unpaidPeople: count((e) => e.open.unpaidPeople),
      waitingExpenses: count((e) => e.open.waitingExpenses),
      lossesWithoutCost: count((e) => e.open.lossesWithoutCost),
      usedWithoutCost: count((e) => e.open.usedWithoutCost),
    },
  };
}

const DAY = 86_400_000;
const day = (time: number) => new Date(time).toISOString().slice(0, 10);
const monthNo = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;

/** The period to compare with: as many days just before, or (`month`) the same days of the month before. */
export function periodBefore(p: Period, whole: "month" | "days"): Period {
  if (whole === "days") {
    const from = Date.parse(p.from);
    return { from: day(from - (Date.parse(p.to) - from) - DAY), to: day(from - DAY) };
  }
  // The same day of the month before, or its last where it is shorter.
  const back = (date: string) => {
    const [y, m, d] = date.split("-").map(Number);
    return day(Math.min(Date.UTC(y!, m! - 2, d!), Date.UTC(y!, m! - 1, 0)));
  };
  return { from: back(p.from), to: back(p.to) };
}

/** What of `amount`, spread evenly over `months` from `start`, falls in `month`; paise left over go to the first months. */
export function spread(amount: bigint, months: number, start: string, month: string): bigint {
  const at = monthNo(month) - monthNo(start);
  if (at < 0 || at >= months) return 0n;
  const n = BigInt(months);
  return amount / n + (BigInt(at) < amount % n ? 1n : 0n);
}
