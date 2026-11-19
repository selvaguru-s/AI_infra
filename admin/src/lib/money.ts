/** Micro-dollars (1e-6 USD, how the ledger stores money) as a dollar amount. */
export const money = (micro: number) => `${micro < 0 ? "-" : ""}$${(Math.abs(micro) / 1e6).toFixed(Math.abs(micro) >= 10_000 || micro === 0 ? 2 : 6)}`;
