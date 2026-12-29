// The only place a trade's starter data lives. Shops pick one when they are created; the choice is
// not stored, so nothing may depend on the key after that. Every list can be changed by the Owner.

export const STARTER_KEYS = ["any", "grocery", "bakery", "clothing", "hardware", "electronics", "stationery"] as const;
export type StarterKey = (typeof STARTER_KEYS)[number];

export type StarterUnit = { name: string; allowsDecimals: boolean };
export type StarterList = {
  label: string;
  categories: string[];
  units: StarterUnit[];
  usesOptions: boolean;
  usesExpiry: boolean;
  usesPacks: boolean;
  expiringSoonDays: number;
};

const u = (name: string, allowsDecimals = false): StarterUnit => ({ name, allowsDecimals });

export const STARTER_LISTS: Record<StarterKey, StarterList> = {
  any: {
    label: "Any shop",
    categories: [],
    units: [u("pcs"), u("box"), u("pack"), u("set"), u("kg", true), u("g"), u("l", true), u("ml"), u("m", true)],
    usesOptions: true,
    usesExpiry: true,
    usesPacks: true,
    expiringSoonDays: 7,
  },
  grocery: {
    label: "Grocery",
    categories: ["Staples", "Snacks", "Beverages", "Dairy", "Household", "Personal care"],
    units: [u("pcs"), u("pack"), u("kg", true), u("g"), u("l", true), u("ml"), u("dozen")],
    usesOptions: false,
    usesExpiry: true,
    usesPacks: true,
    expiringSoonDays: 7,
  },
  bakery: {
    label: "Bakery and food",
    categories: ["Breads", "Cakes", "Pastries", "Cookies", "Beverages", "Ingredients"],
    units: [u("pcs"), u("kg", true), u("g"), u("l", true), u("ml"), u("dozen"), u("box"), u("pack")],
    usesOptions: false,
    usesExpiry: true,
    usesPacks: true,
    expiringSoonDays: 3,
  },
  clothing: {
    label: "Clothing and footwear",
    categories: ["Men", "Women", "Kids", "Accessories"],
    units: [u("pcs"), u("pair"), u("set")],
    usesOptions: true,
    usesExpiry: false,
    usesPacks: false,
    expiringSoonDays: 7,
  },
  hardware: {
    label: "Hardware and electrical",
    categories: ["Tools", "Fasteners", "Plumbing", "Electrical", "Paint", "Building materials"],
    units: [u("pcs"), u("box"), u("m", true), u("ft", true), u("kg", true), u("l", true), u("bag"), u("roll"), u("set")],
    usesOptions: true,
    usesExpiry: false,
    usesPacks: true,
    expiringSoonDays: 7,
  },
  electronics: {
    label: "Electronics",
    categories: ["Mobiles", "Accessories", "Appliances", "Spares"],
    units: [u("pcs"), u("box"), u("set")],
    usesOptions: true,
    usesExpiry: false,
    usesPacks: false,
    expiringSoonDays: 7,
  },
  stationery: {
    label: "Stationery and gifts",
    categories: ["Paper", "Writing", "Office", "Gifts", "Toys"],
    units: [u("pcs"), u("pack"), u("box"), u("set"), u("dozen")],
    usesOptions: true,
    usesExpiry: false,
    usesPacks: true,
    expiringSoonDays: 7,
  },
};

export const STARTER_REASONS: { name: string; isLoss: boolean; isUse?: boolean }[] = [
  { name: "Damaged", isLoss: true },
  { name: "Expired", isLoss: true },
  { name: "Lost or stolen", isLoss: true },
  { name: "Used in the shop", isLoss: false, isUse: true },
  { name: "Given away", isLoss: false },
  { name: "Correction", isLoss: false },
];

// What every shop's expense categories start with. The shop can add, rename and put them away.
export const EXPENSE_CATEGORIES: string[] = [
  "Rent", "Electricity and water", "Phone and internet", "Transport and fuel", "Packaging", "Repairs", "Cleaning", "Stationery",
  "Advertising", "Staff food and welfare", "Salaries and wages", "Goods bought", "Bank charges", "Taxes and fees", "Other",
];

// What every shop's asset categories start with. Kept in Settings, Lists.
export const ASSET_CATEGORIES: string[] = ["Machines", "Furniture", "Devices", "Vehicles", "Tools", "Other"];
