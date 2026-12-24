import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetGroup } from '../../api/types';
import { baseHandlers } from '../../test/fixtures';
import { server } from '../../test/server';
import { renderWithClient } from '../../test/utils';
import { AssetCard } from './AssetCard';
import { deriveAsset, mergeGold, type DisplayAssetGroup } from './assetModel';
import type { LiquidationLine } from '../../lib/liquidation';

const NOW = Date.UTC(2026, 8, 21, 12) / 1000;
const SINCE = Date.UTC(2026, 5, 23, 12) / 1000;
vi.mock('../../lib/useNow', () => ({ useNow: () => new Date(2026, 8, 21, 14, 32).getTime() + 4 * 3_600_000 + 12 * 60_000 }));

const STALE_AT = new Date(2026, 8, 21, 14, 32).getTime();

const eth: AssetGroup = {
  base: 'ETH',
  supported: true,
  priceUsd: 2473,
  earliestSec: SINCE,
  perpOpen: [
    {
      symbol: 'GATE_FUTURE_ETH_USDT',
      venue: 'GATE',
      side: 'LONG',
      qty: 0.1,
      notionalUsd: 247.3,
      entryPrice: 2400,
      markPrice: 2473,
      leverage: 5,
      upnlUsd: 7.3,
      fundingUsd: 1.2,
      feesUsd: 0.1,
      imUsd: 49.46,
      openedAt: SINCE,
    },
  ],
  perpClosed: [],
  borosOpen: [],
  borosHistory: [],
};

function renderCard(
  liquidation: LiquidationLine | { base: string; venue: string; sinceMs: number },
  group: DisplayAssetGroup = eth,
  xauLiquidation?: LiquidationLine,
) {
  return renderWithClient(
    <AssetCard
      group={group}
      xauLiquidation={xauLiquidation}
      derived={deriveAsset(group, {}, SINCE, NOW, undefined)}
      sinceSec={SINCE}
      windowPending={false}
      storedSinceSec={undefined}
      defaultSinceSec={SINCE}
      onChangeSince={vi.fn()}
      backfilling={false}
      supportedCoins={['ETH', 'HYPE', 'BTC']}
      exclusions={{}}
      onExclude={vi.fn()}
      liquidation={liquidation}
    />,
  );
}

describe('asset card liquidation scenarios', () => {
  beforeEach(() => server.use(...baseHandlers()));

  it('keeps both gold tickers, venue marks and independent liquidation lines on one card', () => {
    const [combined] = mergeGold([
      { ...eth, base: 'XAU', supported: false, perpOpen: [{ ...eth.perpOpen[0], symbol: 'GATE_FUTURE_XAU_USDT', markPrice: 3650.25 }] },
      { ...eth, base: 'GOLD', supported: false, perpOpen: [{ ...eth.perpOpen[0], symbol: 'HYPERLIQUID_FUTURE_xyz:GOLD_USDC',
        venue: 'HYPERLIQUID', side: 'SHORT', markPrice: 3648.5 }] },
    ]);
    renderCard({ base: 'GOLD', venue: 'HYPERLIQUID', side: 'short', price: 5472.75, move: 0.50 }, combined,
      { base: 'XAU', venue: 'GATE', side: 'long', price: 912.56, move: -0.75 });
    expect(screen.getByText('XAU')).toBeInTheDocument();
    expect(screen.getByText('XAU:')).toBeInTheDocument();
    expect(screen.queryByText('GOLD / XAU')).not.toBeInTheDocument();
    const xau = screen.getByTitle('GATE_FUTURE_XAU_USDT');
    const gold = screen.getByTitle('HYPERLIQUID_FUTURE_xyz:GOLD_USDC');
    expect(xau).toHaveTextContent('3,650.25');
    expect(gold).toHaveTextContent('GOLD · Hyperliquid');
    expect(gold).toHaveTextContent('3,648.50');
    expect(xau.parentElement).toHaveTextContent('912.56');
    expect(gold.parentElement).toHaveTextContent('5,473');
  });

  it('says there is no estimate, and names the venue and the time on hover', async () => {
    renderCard({ base: 'ETH', venue: 'Hyperliquid', sinceMs: STALE_AT });

    const trigger = screen.getByRole('button', { name: /No liquidation estimate/ });
    expect(trigger).toHaveTextContent('No liquidation estimate');

    await userEvent.hover(trigger);
    expect(
      await screen.findByText(
        'No Hyperliquid price from Gate for 4h 12m.',
      ),
    ).toBeInTheDocument();
  });
});
