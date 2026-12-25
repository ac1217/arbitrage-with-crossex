import nock from 'nock';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { makeClients } from '../../src/core/clients';
import { resolveDeal } from '../../src/engine/create';
import { gate, HOST, makeTestApp, mockGateGet, TEST_KEY, TEST_SECRET } from './helpers/gate-nock';

interface SymbolRow {
  symbol: string;
  base: string;
}

const row = (symbol: string, exchange: string) => ({
  symbol,
  exchange_type: exchange,
  business_type: 'FUTURE',
  state: 'live',
  min_size: '0.01',
  min_notional: '5',
  lot_size: '0.01',
  tick_size: '0.01',
  max_num_orders: '100',
  max_market_size: '10000',
  max_limit_size: '100000',
  contract_size: '1',
  liquidation_fee: '0.001',
  delist_time: '0',
});

describe('GET /api/symbols — every CrossEx coin', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app?.close();
  });

  it('lists every live perp coin, not only the Boros coins (the tickets search them all)', async () => {
    app = makeTestApp();
    mockGateGet('/rule/symbols', {
      body: [row('GATE_FUTURE_ETH_USDT', 'GATE'), row('GATE_FUTURE_BTC_USDT', 'GATE'), row('GATE_FUTURE_SOL_USDT', 'GATE')],
    });

    const res = await app.inject({ method: 'GET', url: '/api/symbols', headers: HOST });

    expect(res.statusCode).toBe(200);
    const rows: SymbolRow[] = res.json().data;
    expect(rows.map((r) => r.symbol).sort()).toEqual(['GATE_FUTURE_BTC_USDT', 'GATE_FUTURE_ETH_USDT', 'GATE_FUTURE_SOL_USDT']);
  });

  it('leaves out every perp whose book the app cannot read', async () => {
    app = makeTestApp();
    mockGateGet('/rule/symbols', {
      body: [
        row('GATE_FUTURE_TSLA_USDT', 'GATE'),
        { ...row('HYPERLIQUID_FUTURE_ETH_USDC', 'HYPERLIQUID'), tag: '' },
        { ...row('HYPERLIQUID_FUTURE_TSLA_USDC', 'HYPERLIQUID'), tag: 'xyz' },
        row('HYPERLIQUID_FUTURE_kPEPE_USDC', 'HYPERLIQUID'),
        row('DERIBIT_FUTURE_ETH_USDC', 'DERIBIT'),
      ],
    });
    mockGateGet('/rule/risk_limits', { body: [] });

    const res = await app.inject({ method: 'GET', url: '/api/symbols', headers: HOST });

    expect((res.json().data as SymbolRow[]).map((r) => r.symbol).sort()).toEqual(['GATE_FUTURE_TSLA_USDT', 'HYPERLIQUID_FUTURE_ETH_USDC']);
    const one = await app.inject({ method: 'GET', url: '/api/symbols/HYPERLIQUID_FUTURE_TSLA_USDC', headers: HOST });
    expect(one.statusCode, one.body).toBe(200);
  });
});

const xyz = (ticker: string, support = 'true') => ({
  ...row(`HYPERLIQUID_FUTURE_xyz:${ticker}_USDC`, 'HYPERLIQUID'),
  tag: 'xyz', support_cross: support, lot_size: '0.001', min_notional: '10',
});
const amzn = xyz('AMZN');
const gateAmzn = row('GATE_FUTURE_AMZN_USDT', 'GATE');
const alias = { ...amzn, symbol: 'HYPERLIQUID_FUTURE_AMZN_USDC' };
const hl = () => nock('https://api.hyperliquid.xyz');

describe('Hyperliquid xyz contracts', () => {
  let app: FastifyInstance;
  afterEach(async () => { await app?.close(); });

  it('groups by ticker, excludes aliases and unrelated commodities, and excludes unhedgeable pairs from multiOnly', async () => {
    app = makeTestApp();
    mockGateGet('/rule/symbols', { body: [
      gateAmzn, alias, amzn, xyz('GOOGL'), xyz('SILVER'), xyz('MSTR', 'false'), row('GATE_FUTURE_MSTR_USDT', 'GATE'),
    ] });
    hl().post('/info', { type: 'perpCategories' }).reply(200, [
      ['xyz:AMZN', 'stocks'], ['xyz:GOOGL', 'stocks'], ['xyz:SILVER', 'commodities'], ['xyz:MSTR', 'stocks'],
    ]);
    const get = async (query: string) => (await app.inject({ method: 'GET', url: '/api/symbols' + query, headers: HOST })).json().data;
    expect(await get('?base=AMZN')).toMatchObject([
      { symbol: gateAmzn.symbol, base: 'AMZN' }, { symbol: amzn.symbol, base: 'AMZN', crossSupported: true },
    ]);
    expect((await get('?exchange=HYPERLIQUID')).map((r: SymbolRow) => r.base)).toEqual(['AMZN', 'GOOGL', 'MSTR']);
    expect(await get('?q=MSTR&exchange=HYPERLIQUID')).toMatchObject([{ crossSupported: false }]);
    expect((await get('?multiOnly=1')).map((r: SymbolRow) => r.symbol)).toEqual([gateAmzn.symbol, amzn.symbol]);
    mockGateGet('/rule/risk_limits', { query: { symbols: amzn.symbol }, body: [
      { symbol: amzn.symbol, tiers: [{ leverage_max: '20', max_risk_limit_value: '10000' }] },
    ] });
    expect(await get('/' + encodeURIComponent(amzn.symbol))).toMatchObject({ symbol: amzn.symbol, leverageMax: 20 });
  });

  it('does not pair the xyz stock with a same-ticker Gate coin even if both allow cross margin', async () => {
    const clients = makeClients({ key: TEST_KEY, secret: TEST_SECRET });
    for (const ticker of ['BB', 'CVX', 'QNT', 'STX']) {
      const equity = xyz(ticker);
      const coin = row(`GATE_FUTURE_${ticker}_USDT`, 'GATE');
      mockGateGet('/rule/symbols', { body: [coin, equity] });
      await expect(resolveDeal(clients, {
        id: 'stock-vs-coin', execution: 'taker', qty: '1',
        a: { symbol: coin.symbol, side: 'BUY' }, b: { symbol: equity.symbol, side: 'SELL' },
      }, 0)).rejects.toThrow(/different coins/);
    }
  });

  it('keeps ordinary venues working if category lookup fails', async () => {
    app = makeTestApp();
    mockGateGet('/rule/symbols', { body: [gateAmzn, amzn, alias] });
    hl().post('/info', { type: 'perpCategories' }).reply(503);
    const res = await app.inject({ method: 'GET', url: '/api/symbols', headers: HOST });
    expect(res.json().data).toMatchObject([{ symbol: gateAmzn.symbol }]);
  });

  it('lists only the qualified gold contract under XAU, even if stock classification is unavailable', async () => {
    app = makeTestApp();
    const xau = row('GATE_FUTURE_XAU_USDT', 'GATE');
    const gold = xyz('GOLD');
    mockGateGet('/rule/symbols', { body: [
      xau, gold, { ...gold, symbol: 'HYPERLIQUID_FUTURE_GOLD_USDC' }, xyz('SILVER'), amzn,
    ] });
    hl().post('/info', { type: 'perpCategories' }).reply(503);
    const res = await app.inject({ method: 'GET', url: '/api/symbols?base=XAU&multiOnly=1', headers: HOST });
    expect(res.json().data).toMatchObject([
      { symbol: xau.symbol, base: 'XAU' }, { symbol: gold.symbol, base: 'XAU', crossSupported: true },
    ]);
  });

  it.each([['AMZN', 'AMZN'], ['XAU', 'GOLD']])('pairs Gate %s with xyz:%s, keeping native books and contracts', async (base, ticker) => {
    const gateLeg = row(`GATE_FUTURE_${base}_USDT`, 'GATE');
    const hlLeg = xyz(ticker);
    const bookCoin = `xyz:${ticker}`;
    app = makeTestApp();
    const modes: number[] = [];
    hl().persist().post('/info', (body) => {
      if (body.type !== 'l2Book' || body.coin !== bookCoin) return false;
      modes.push(body.nSigFigs ?? 0);
      return true;
    }).reply(200, { coin: bookCoin, levels: [[{ px: '269.99', sz: '100' }], [{ px: '270.01', sz: '100' }]] });
    const touch = await app.inject({ method: 'GET', url: '/api/books/' + encodeURIComponent(hlLeg.symbol), headers: HOST });
    expect(touch.json().data).toMatchObject({ symbol: hlLeg.symbol, mid: 270 });
    gate().get(`/api/v4/futures/usdt/contracts/${base}_USDT`).reply(200, { quanto_multiplier: '0.01', order_price_round: '0.01' });
    gate().persist().get('/api/v4/futures/usdt/order_book').query(true).reply(200, {
      bids: [{ p: '269.99', s: 10000 }], asks: [{ p: '270.01', s: 10000 }],
    });
    mockGateGet('/fee', { fixture: 'fee.json' });
    mockGateGet('/rule/symbols', { query: { symbols: gateLeg.symbol + ',' + hlLeg.symbol }, body: [gateLeg, hlLeg], times: 2 });
    const a = { symbol: gateLeg.symbol, side: 'BUY' } as const;
    const b = { symbol: hlLeg.symbol, side: 'SELL' } as const;
    const actions = [a, b].map((leg) => ({ ...leg, kind: 'open-market', notional: '271', pairGroupId: base }));
    const res = await app.inject({ method: 'POST', url: '/api/preview', headers: HOST, payload: { actions } });
    expect(res.json().data.previews).toMatchObject([
      { ...a, violations: [], fillEstimate: { avgPrice: 270.01 } },
      { ...b, violations: [], fillEstimate: { avgPrice: 269.99 } },
    ]);
    expect(res.json().data.previews.map((p: { qty: string }) => Number(p.qty))).toEqual([1, 1]);
    expect(res.json().data.makerLeg).toBeTruthy();
    expect(modes.sort()).toEqual([0, 0, 3, 4]);

    const clients = makeClients({ key: TEST_KEY, secret: TEST_SECRET });
    mockGateGet('/account', { fixture: 'account.json' });
    const deal = await resolveDeal(clients, {
      id: 'xyz-test', execution: 'taker', a, b, qty: '1', leverage: { a: 5, b: 5 },
    }, 0, { refPriceA: '270', preflight: { getReferencePrice: async () => 270 } });
    expect(deal.b?.contract).toBe(hlLeg.symbol);
  });

  it('refuses opens with an alias, unavailable or unknown cross support, but keeps reduce-only exits', async () => {
    const clients = makeClients({ key: TEST_KEY, secret: TEST_SECRET });
    for (const rule of [alias, xyz('GOLD', 'false'), xyz('MSTR', 'false'), xyz('GOOGL', '')]) {
      mockGateGet('/rule/symbols', { body: [rule] });
      await expect(resolveDeal(clients, {
        id: 'xyz-test', execution: 'taker', a: { symbol: rule.symbol, side: 'BUY' }, qty: '1',
      }, 0)).rejects.toThrow(/can't be traded/);
    }
    mockGateGet('/rule/symbols', { body: [xyz('AMZN', 'false')] });
    mockGateGet('/positions', { body: [{ symbol: amzn.symbol, position_qty: '-1' }] });
    const close = await resolveDeal(clients, {
      id: 'xyz-close', execution: 'taker', a: { symbol: amzn.symbol, side: 'BUY', reduceOnly: true }, qty: '1',
    }, 0);
    expect(close.a).toMatchObject({ contract: amzn.symbol, reduceOnly: true });
  });
});
