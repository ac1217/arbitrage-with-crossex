import axios from 'axios';
import type { FastifyInstance } from 'fastify';
import type { TaggedRule } from '../../core/clients';
import { CoreError } from '../../core/errors';
import { BOOK_VENUES } from '../../core/estimate/books';
import { canOpenCross } from '../../core/openCheck';
import { isQuoteTwin, isXyzSymbol, normalizeSymbol, pairBase, parseBookSymbol, parseSymbol, XYZ_GOLD } from '../../core/numbers';
import type { AppDeps } from '../app';
import { TTL } from '../cache';
import { positionLimitFor } from './leverage';

interface SymbolInfo {
  symbol: string;
  exchange: string;
  base: string;
  quote: string;
  tickSize: string;
  lotSize: string;
  minSize: string;
  /** Live-API truth: Gate returns null on symbols without the limit (the SDK's
   * `string` typing lies) — null means "no limit" everywhere downstream. */
  minNotional: string | null;
  maxMarketSize: string | null;
  maxLimitSize: string | null;
  contractSize: string | null;
  state: string;
  tag: string;
  crossSupported?: boolean;
}

interface SymbolsQuery {
  q?: string;
  base?: string;
  exchange?: string;
  multiOnly?: string;
  fresh?: string;
}

function toInfo(rule: TaggedRule): SymbolInfo {
  const { exchange, base, quote } = parseSymbol(rule.symbol);
  return {
    symbol: rule.symbol,
    exchange,
    base,
    quote,
    tickSize: rule.tickSize,
    lotSize: rule.lotSize,
    minSize: rule.minSize,
    minNotional: rule.minNotional,
    maxMarketSize: rule.maxMarketSize,
    maxLimitSize: rule.maxLimitSize,
    contractSize: rule.contractSize,
    state: rule.state,
    tag: rule.tag ?? '',
    ...(isXyzSymbol(rule.symbol) ? { crossSupported: canOpenCross(rule) } : {}),
  };
}

// xyz also lists commodities, FX and indices. Match the venue's stock
// classification rather than guessing from a ticker or maintaining a whitelist.
async function xyzStocks(): Promise<Set<string>> {
  const { data } = await axios.post('https://api.hyperliquid.xyz/info', { type: 'perpCategories' }, { timeout: 2500 });
  const stocks = new Set<string>();
  for (const row of data) {
    if (Array.isArray(row) && row[1] === 'stocks' && typeof row[0] === 'string' && row[0].startsWith('xyz:')) {
      stocks.add(row[0]);
    }
  }
  return stocks;
}

// Keep livePerps native for Boros risk checks. Only the ticket groups xyz:GOLD under XAU.
function ticketInfo(s: SymbolInfo): SymbolInfo {
  return s.symbol === XYZ_GOLD ? { ...s, base: pairBase(s.symbol) } : s;
}

function hasReadableBook(s: SymbolInfo, stocks: Set<string>): boolean {
  if (isXyzSymbol(s.symbol)) return s.tag === 'xyz' && (s.symbol === XYZ_GOLD || stocks.has(parseBookSymbol(s.symbol).base));
  return BOOK_VENUES.has(s.exchange) && s.tag === '' && s.symbol === s.symbol.toUpperCase();
}

/** Cached full rule list mapped to SymbolInfo, filtered to live FUTURE perps
 * (minus the excluded USDC twins). Every coin CrossEx lists: the perp tickets
 * trade any of them. Boros markets, alerts and Opportunities keep their own
 * SUPPORTED_COINS gate (src/core/coins.ts). */
export async function livePerps(
  deps: AppDeps,
  fresh: boolean,
): Promise<{ list: SymbolInfo[]; stale: boolean }> {
  const { value, stale } = await deps.cache.get(
    'rules:all',
    TTL.static,
    async () => (await deps.getClients().crossEx.listCrossexRuleSymbols()).body,
    { fresh },
  );
  const list = value
    .filter((r) => r.businessType === 'FUTURE' && r.state === 'live' && Number(r.delistTime ?? '0') === 0)
    .map(toInfo)
    .filter((s) => !isQuoteTwin(s.exchange, s.quote));
  return { list, stale };
}

export function symbolsRoutes(deps: AppDeps) {
  return async function plugin(app: FastifyInstance): Promise<void> {
    app.get('/symbols', async (req, reply) => {
      const q = req.query as SymbolsQuery;
      const fresh = q.fresh === '1';
      const { list: live, stale } = await livePerps(deps, fresh);
      const stocks = live.some((s) => isXyzSymbol(s.symbol))
        ? await deps.cache.get('hl:xyz-stocks', TTL.static, xyzStocks, { fresh }).then((r) => r.value, () => new Set<string>())
        : new Set<string>();
      const list = live.filter((s) => hasReadableBook(s, stocks)).map(ticketInfo);

      // Venue counts come from the whole tradable list so ?q= etc. don't skew multiOnly.
      const venuesByBase = new Map<string, Set<string>>();
      for (const s of list) {
        if (s.crossSupported === false) continue;
        const set = venuesByBase.get(s.base) ?? new Set<string>();
        set.add(s.exchange);
        venuesByBase.set(s.base, set);
      }

      let out = list;
      if (q.q) {
        const needle = q.q.toUpperCase();
        out = out.filter((s) => s.base.includes(needle) || s.symbol.toUpperCase().includes(needle));
      }
      if (q.base) {
        const base = q.base.toUpperCase();
        out = out.filter((s) => s.base === base);
      }
      if (q.exchange) {
        const exchange = q.exchange.toUpperCase();
        out = out.filter((s) => s.exchange === exchange);
      }
      if (q.multiOnly === '1') {
        out = out.filter((s) => s.crossSupported !== false && (venuesByBase.get(s.base)?.size ?? 0) >= 2);
      }
      return reply.ok(out, { stale });
    });

    app.get('/symbols/:symbol', async (req, reply) => {
      const symbol = normalizeSymbol((req.params as { symbol: string }).symbol);
      const fresh = (req.query as { fresh?: string }).fresh === '1';
      const { list, stale } = await livePerps(deps, fresh);
      const info = list.find((s) => s.symbol === symbol);
      if (!info) throw new CoreError(`${symbol} is not on CrossEx`, 'symbol-invalid');
      const limit = await positionLimitFor(deps, symbol, fresh).catch((err: unknown) => {
        if (err instanceof CoreError && err.category === 'leverage') return null;
        throw err;
      });
      return reply.ok({ ...ticketInfo(info), leverageMax: limit?.leverage ?? 0, positionMaxUsd: limit?.maxUsd ?? 0 }, { stale });
    });
  };
}
