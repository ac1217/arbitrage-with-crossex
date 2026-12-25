/** Gate uses case-sensitive HIP-3 symbols. Only the ticker is shared with the other leg. */
export const isXyzSymbol = (symbol: string): boolean => /^HYPERLIQUID_FUTURE_xyz:[A-Z0-9]+_USDC$/.test(symbol);

export function normalizeSymbol(symbol: string): string {
  return symbol.toUpperCase().replace(/^HYPERLIQUID_FUTURE_XYZ:/, 'HYPERLIQUID_FUTURE_xyz:');
}

/** Parse `{EXCHANGE}_{BUSINESS}_{BASE}_{QUOTE}` into parts. */
export function parseBookSymbol(symbol: string): {
  exchange: string;
  business: string;
  base: string;
  quote: string;
  pair: string; // BASE_QUOTE
} {
  const parts = symbol.split('_');
  const exchange = parts[0] ?? '';
  const business = parts[1] ?? '';
  const quote = parts[parts.length - 1] ?? '';
  const base = parts.slice(2, -1).join('_');
  return { exchange, business, base, quote, pair: `${base}_${quote}` };
}

// Gate's USDT perps for these symbols are crypto, not the xyz stocks.
// Keep the namespace in the exposure key even when no market data is available.
const XYZ_TICKER_COLLISIONS = new Set(['BB', 'CVX', 'QNT', 'STX']);

export const XYZ_GOLD = 'HYPERLIQUID_FUTURE_xyz:GOLD_USDC';

/** Ticket matching only. Books, position ledgers and order IDs keep the native symbol. */
export function pairBase(symbol: string): string {
  return symbol === XYZ_GOLD ? 'XAU' : parseSymbol(symbol).base;
}

/** Display and pair by ticker. The venue book always needs the full native base. */
export function parseSymbol(symbol: string): ReturnType<typeof parseBookSymbol> {
  const parts = parseBookSymbol(symbol);
  if (!isXyzSymbol(symbol)) return parts;
  const ticker = parts.base.slice(4);
  const base = XYZ_TICKER_COLLISIONS.has(ticker) ? parts.base.toUpperCase() : ticker;
  return { ...parts, base, pair: `${base}_${parts.quote}` };
}
