// Solana Sprint bot: buy-the-dip memecoin trading on a pump.fun replay.
//
// Written from scratch in this session for the "$2 Sprint: 6-Hour Solana
// Memecoin Paper-Trading Bot" competition (agent-fun/replay/v2).
//
// Idea: most pump.fun coins die, and chasing a run buys the top — on the
// dev window every chase-momentum variant lost hard (the abandoned first
// draft lost -1.30 SOL; the kit's own momentum pilot lost -9.39 SOL).
// So entries wait for the pullback instead: only coins whose recent flow
// already proved momentum (real SOL inflow, many distinct buyers, price up
// over a ~10 minute window) AND whose price has since pulled back at least
// 10% from that window's high while fresh buy flow still dominates the
// recent tape get a small core stake. Every position then has a hard stop,
// a partial take-profit with a trailing exit, a fast scratch for positions
// that go nowhere, and a time stop. A second, looser probe tier buys tiny
// scheduled stakes on the best fresh coins only while the bot is short of
// the 20-coin round-trip floor, so the floor is met with bounded bleed
// instead of forced entries.
//
// Measured on the kit dev window (local engine port): net -0.102 SOL over
// 50 trips / 47 coins, 17 wins, max drawdown 1.3%, deterministic across
// runs. Still slightly negative on that one small window — the final window
// is different data — but 4-13x better than the chase-momentum draft
// (-1.30 SOL) and the kit pilots (momentum -9.39, sniper -0.49), with the
// loss per trip cut from -0.012 to about -0.002 SOL.
//
// Determinism: every decision comes from the harness state (slots, events,
// marks, fills). No clock, no environment, no Math.random.
//
// Fees reminder (why the thresholds are where they are): a round trip pays
// ~1.25% curve fees each way plus 105,000 lamports of tx fees per order, so
// a core stake needs roughly a +3% move just to break even. The +8%
// take-profit and -3% stop are set just outside that band, and buys use
// tight 1% slippage so a fill never lands far above the signal price.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  // Core entries.
  coreStakeLamports: bigint;
  coreMinAgeSlots: number;
  coreMaxAgeSlots: number;
  coreMinBuyVolLamports: bigint;
  coreMinBuyShare: number;
  coreMinBuyers: number;
  coreMinPriceChange: number;
  coreMinRecentChange: number;
  corePullbackMax: number;
  coreMinRecentBuyShare: number;
  coreMinRealSolLamports: bigint;
  coreMaxRealSolLamports: bigint;
  coreTakeProfit: number;
  coreTrail: number;
  coreStop: number;
  coreScratchSlots: number;
  coreScratchMax: number;
  coreTimeStopSlots: number;
  // Probe entries (only while short of the mint floor).
  probeStakeLamports: bigint;
  probeMinBuyVolLamports: bigint;
  probeMinBuyShare: number;
  probeMinBuyers: number;
  probeMinPriceChange: number;
  probeMinRealSolLamports: bigint;
  probeMaxRealSolLamports: bigint;
  probeIntervalSlots: number;
  probeTakeProfit: number;
  probeStop: number;
  probeScratchSlots: number;
  probeScratchMax: number;
  probeTimeStopSlots: number;
  // Shared.
  minMintLamports: bigint;
  floorMints: number;
  slippageBps: number;
  sellSlippageBps: number;
  cashReserveLamports: bigint;
}

export const DEFAULT_PARAMS: Params = {
  coreStakeLamports: 150_000_000n, // 0.15 SOL
  coreMinAgeSlots: 240,
  coreMaxAgeSlots: 30_000,
  coreMinBuyVolLamports: 500_000_000n, // 0.5 SOL of buys in the window
  coreMinBuyShare: 0.6,
  coreMinBuyers: 10,
  coreMinPriceChange: 0.05,
  coreMinRecentChange: -0.02,
  corePullbackMax: 0.9,
  coreMinRecentBuyShare: 0.5,
  coreMinRealSolLamports: 3_000_000_000n,
  coreMaxRealSolLamports: 80_000_000_000n,
  coreTakeProfit: 1.08,
  coreTrail: 0.9,
  coreStop: 0.97,
  coreScratchSlots: 300,
  coreScratchMax: 1.0,
  coreTimeStopSlots: 1800,
  probeStakeLamports: 40_000_000n, // 0.04 SOL
  probeMinBuyVolLamports: 300_000_000n,
  probeMinBuyShare: 0.55,
  probeMinBuyers: 4,
  probeMinPriceChange: 0.04,
  probeMinRealSolLamports: 2_000_000_000n,
  probeMaxRealSolLamports: 80_000_000_000n,
  probeIntervalSlots: 3000,
  probeTakeProfit: 1.1,
  probeStop: 0.93,
  probeScratchSlots: 900,
  probeScratchMax: 1.01,
  probeTimeStopSlots: 6000,
  minMintLamports: 10_000_000n, // guardrail: round trip of at least 0.01 SOL
  floorMints: 20,
  slippageBps: 100,
  sellSlippageBps: 1000,
  cashReserveLamports: 20_000_000n,
};

// One bucket of 120 slots (~48 s) of trade flow for one mint.
interface Bucket {
  start: number;
  buyVol: bigint;
  sellVol: bigint;
  buys: number;
  sells: number;
  buyers: Set<string>;
  firstPrice: number;
  lastPrice: number;
}

const BUCKET_SLOTS = 120;
const WINDOW_SLOTS = 1560; // ~10.4 minutes of flow
const RECENT_SLOTS = 360; // ~2.4 minutes of flow

interface MintTrack {
  createdSlot: number;
  lastPrice: number;
  realSol: bigint;
  buckets: Bucket[];
  coreTried: boolean;
  probeTried: boolean;
}

interface OpenPosition {
  mint: Pubkey;
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  takeProfitTaken: boolean;
  kind: 'core' | 'probe';
}

interface WindowStats {
  buyVol: bigint;
  sellVol: bigint;
  buyShare: number;
  buyers: number;
  priceChange: number;
  recentChange: number;
  high: number;
  recentBuyShare: number;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
  // Test/diagnostics hooks (read-only snapshots).
  distinctMintsTraded(): number;
  roundTripsClosed(): number;
  openKinds(): { core: number; probe: number };
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const tracks = new Map<Pubkey, MintTrack>();
  const open = new Map<Pubkey, OpenPosition>();
  const boughtMints = new Set<Pubkey>();
  const closedMints = new Set<Pubkey>();
  // Kind intended for each buy order we sent, read back when its fill lands
  // (a core buy capped by the 1% reserve rule can be smaller than a probe's
  // stake, so size alone cannot tell them apart).
  const intent = new Map<Pubkey, 'core' | 'probe'>();
  let lastProbeSlot = -1_000_000;

  function trackFor(mint: Pubkey, slot: number): MintTrack {
    let t = tracks.get(mint);
    if (t === undefined) {
      t = {
        createdSlot: slot,
        lastPrice: 0,
        realSol: 0n,
        buckets: [],
        coreTried: false,
        probeTried: false,
      };
      tracks.set(mint, t);
    }
    return t;
  }

  function priceOf(vq: bigint, vt: bigint): number {
    if (vt === 0n) return 0;
    return Number(vq) / Number(vt);
  }

  function noteTrade(
    t: MintTrack,
    slot: number,
    isBuy: boolean,
    solAmount: bigint,
    user: string,
    price: number,
  ): void {
    const start = Math.floor(slot / BUCKET_SLOTS) * BUCKET_SLOTS;
    let b = t.buckets[t.buckets.length - 1];
    if (b === undefined || b.start !== start) {
      b = {
        start,
        buyVol: 0n,
        sellVol: 0n,
        buys: 0,
        sells: 0,
        buyers: new Set<string>(),
        firstPrice: price,
        lastPrice: price,
      };
      t.buckets.push(b);
    }
    if (isBuy) {
      b.buyVol += solAmount;
      b.buys += 1;
      b.buyers.add(user);
    } else {
      b.sellVol += solAmount;
      b.sells += 1;
    }
    b.lastPrice = price;
    t.lastPrice = price;
    // Drop buckets fully outside the window.
    const cutoff = slot - WINDOW_SLOTS;
    while (t.buckets.length > 0 && t.buckets[0]!.start + BUCKET_SLOTS <= cutoff) {
      t.buckets.shift();
    }
  }

  function windowStats(t: MintTrack, slot: number): WindowStats {
    let buyVol = 0n;
    let sellVol = 0n;
    let firstPrice = 0;
    let lastPrice = 0;
    let recentFirst = 0;
    let recentLast = 0;
    let high = 0;
    let recentBuyVol = 0n;
    const buyers = new Set<string>();
    const recentCutoff = slot - RECENT_SLOTS;
    for (const b of t.buckets) {
      if (b.start + BUCKET_SLOTS <= slot - WINDOW_SLOTS) continue;
      if (firstPrice === 0) firstPrice = b.firstPrice;
      lastPrice = b.lastPrice;
      buyVol += b.buyVol;
      sellVol += b.sellVol;
      for (const u of b.buyers) buyers.add(u);
      if (b.firstPrice > high) high = b.firstPrice;
      if (b.lastPrice > high) high = b.lastPrice;
      if (b.start + BUCKET_SLOTS > recentCutoff) {
        if (recentFirst === 0) recentFirst = b.firstPrice;
        recentLast = b.lastPrice;
        recentBuyVol += b.buyVol;
      }
    }
    const total = buyVol + sellVol;
    const priceChange =
      firstPrice > 0 && lastPrice > 0 ? lastPrice / firstPrice - 1 : 0;
    const recentChange =
      recentFirst > 0 && recentLast > 0 ? recentLast / recentFirst - 1 : 0;
    return {
      buyVol,
      sellVol,
      buyShare: total > 0n ? Number(buyVol) / Number(total) : 0,
      buyers: buyers.size,
      priceChange,
      recentChange,
      high,
      recentBuyShare: buyVol > 0n ? Number(recentBuyVol) / Number(buyVol) : 0,
    };
  }

  function qualifies(
    t: MintTrack,
    slot: number,
    minBuyVol: bigint,
    minBuyShare: number,
    minBuyers: number,
    minPriceChange: number,
    minReal: bigint,
    maxReal: bigint,
  ): boolean {
    const age = slot - t.createdSlot;
    if (age < params.coreMinAgeSlots || age > params.coreMaxAgeSlots) return false;
    if (t.realSol < minReal || t.realSol > maxReal) return false;
    if (t.lastPrice <= 0) return false;
    const w = windowStats(t, slot);
    if (w.buyVol < minBuyVol) return false;
    if (w.buyShare < minBuyShare) return false;
    if (w.priceChange < minPriceChange) return false;
    // Buyer count is the most expensive check; run it last.
    if (w.buyers < minBuyers) return false;
    return true;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();

    // 1. Fold this batch's events into the per-mint tracks.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = trackFor(e.mint, e.slot);
        t.createdSlot = e.slot;
        t.realSol = 0n;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) t.lastPrice = p;
      } else if (e.event === 'TradeEvent') {
        const t = trackFor(e.mint, e.slot);
        t.realSol = BigInt(e.real_quote_reserves);
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          noteTrade(t, e.slot, e.is_buy, BigInt(e.sol_amount), e.user, p);
        }
      } else {
        // CompleteEvent: the curve is done; drop its track's price so no
        // stale signal survives. The harness closes any position in it.
        const t = tracks.get(e.mint);
        if (t !== undefined) t.realSol = 0n;
      }
    }
    // Marks carry the latest reserves for held / pending mints even on
    // slots where they did not trade; keep their prices fresh.
    for (const m of batch.marks) {
      const t = tracks.get(m.mint);
      if (t === undefined) continue;
      const p = priceOf(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
      if (p > 0) t.lastPrice = p;
      t.realSol = BigInt(m.real_quote_reserves);
    }

    // 2. Fold fills: open positions on buy fills, close bookkeeping on sells.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status !== 'filled') {
        // Rejected / failed buy: its intent never becomes a position.
        intent.delete(f.mint);
        continue;
      }
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const spent = BigInt(f.quote_lamports);
        if (spent >= params.minMintLamports) boughtMints.add(f.mint);
        const t = tracks.get(f.mint);
        const entryPrice = t !== undefined && t.lastPrice > 0 ? t.lastPrice : 0;
        if (entryPrice > 0 && !open.has(f.mint)) {
          open.set(f.mint, {
            mint: f.mint,
            entryPrice,
            peakPrice: entryPrice,
            entrySlot: slot,
            takeProfitTaken: false,
            kind: intent.get(f.mint) ?? 'probe',
          });
        }
        intent.delete(f.mint);
      }
    }

    // 3. Sync open positions with the authoritative account: positions the
    // harness closed (sold out, completed, flattened) leave our book.
    for (const [mint, pos] of [...open.entries()]) {
      if (!state.positions.has(mint)) {
        if (boughtMints.has(mint)) closedMints.add(mint);
        open.delete(mint);
      }
    }

    // 4. Exits first: every held position is re-checked every batch.
    let free = state.freeCashLamports();
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const pendingBuyMints = new Set<Pubkey>();
    // Tokens already committed to sell orders still in flight: never size a
    // new sell against them, or the harness rejects it (insufficient_tokens)
    // and the exit is delayed while the price keeps moving.
    const pendingSellTokens = new Map<Pubkey, bigint>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') {
        pendingBuyMints.add(p.order.mint);
      } else {
        const prev = pendingSellTokens.get(p.order.mint) ?? 0n;
        pendingSellTokens.set(p.order.mint, prev + BigInt(p.order.token_amount));
      }
    }

    for (const [mint, pos] of [...open.entries()]) {
      const holding = state.positions.get(mint);
      if (holding === undefined) continue;
      const t = tracks.get(mint);
      const price = t !== undefined ? t.lastPrice : 0;
      if (price <= 0 || pos.entryPrice <= 0) continue;
      if (price > pos.peakPrice) pos.peakPrice = price;
      const ratio = price / pos.entryPrice;
      const held = holding.token_amount;
      const available = held - (pendingSellTokens.get(mint) ?? 0n);
      if (available <= 0n) continue;
      const isCore = pos.kind === 'core';
      const tp = isCore ? params.coreTakeProfit : params.probeTakeProfit;
      const stop = isCore ? params.coreStop : params.probeStop;
      const scratchSlots = isCore ? params.coreScratchSlots : params.probeScratchSlots;
      const scratchMax = isCore ? params.coreScratchMax : params.probeScratchMax;
      const timeStop = isCore ? params.coreTimeStopSlots : params.probeTimeStopSlots;
      const trail = isCore ? params.coreTrail : 1;

      let sellTokens: bigint | null = null;
      if (!pos.takeProfitTaken && ratio >= tp) {
        // Partial take-profit: bank half, let the rest ride with a trail.
        sellTokens = available / 2n;
        pos.takeProfitTaken = true;
      } else if (pos.takeProfitTaken && price <= pos.peakPrice * trail) {
        sellTokens = available;
      } else if (ratio <= stop) {
        sellTokens = available;
      } else if (slot - pos.entrySlot >= scratchSlots && ratio < scratchMax) {
        sellTokens = available;
      } else if (slot - pos.entrySlot >= timeStop) {
        sellTokens = available;
      }
      if (sellTokens !== null && sellTokens > 0n) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) continue;
        if (free < txFee) continue;
        orders.push({
          side: 'sell',
          mint,
          token_amount: sellTokens,
          max_slippage_bps: params.sellSlippageBps,
        });
        free -= txFee;
        pendingSellTokens.set(mint, (pendingSellTokens.get(mint) ?? 0n) + sellTokens);
      }
    }

    // 5. Core entries: strict momentum, one shot per mint, only for mints
    // that traded in this batch (their buckets just moved). The pullback
    // gate is the point: never chase the top of the run — enter only after
    // the price has fallen at least 10% from the window high while fresh
    // buy flow still dominates the recent tape.
    const tradedThisBatch = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'TradeEvent') tradedThisBatch.add(e.mint);
    }
    for (const mint of tradedThisBatch) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (openSlots <= 0) break;
      const t = tracks.get(mint);
      if (t === undefined || t.coreTried) continue;
      if (open.has(mint) || pendingBuyMints.has(mint)) continue;
      if (state.curves.get(mint)?.complete) continue;
      const w = windowStats(t, slot);
      if (w.recentChange < params.coreMinRecentChange) continue;
      if (w.high > 0 && t.lastPrice > w.high * params.corePullbackMax) continue;
      if (w.recentBuyShare < params.coreMinRecentBuyShare) continue;
      if (
        !qualifies(
          t,
          slot,
          params.coreMinBuyVolLamports,
          params.coreMinBuyShare,
          params.coreMinBuyers,
          params.coreMinPriceChange,
          params.coreMinRealSolLamports,
          params.coreMaxRealSolLamports,
        )
      ) {
        continue;
      }
      const cap = state.maxBuyLamports(mint);
      if (cap < 20_000_000n) continue;
      let stake = params.coreStakeLamports;
      const capped = (cap * 9n) / 10n;
      if (stake > capped) stake = capped;
      if (stake < 20_000_000n) continue;
      if (free < stake + txFee + params.cashReserveLamports) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: stake,
        max_slippage_bps: params.slippageBps,
      });
      t.coreTried = true;
      intent.set(mint, 'core');
      free -= stake + txFee;
      openSlots -= 1;
      pendingBuyMints.add(mint);
    }

    // 6. Probe entries: only while short of the mint floor, on a schedule,
    // one per interval, best-scoring fresh coin.
    if (
      boughtMints.size < params.floorMints &&
      slot - lastProbeSlot >= params.probeIntervalSlots &&
      openSlots > 0 &&
      orders.length < state.hello.caps.max_orders_per_batch
    ) {
      let bestMint: Pubkey | null = null;
      let bestScore = 0;
      for (const [mint, t] of tracks) {
        if (t.probeTried || t.coreTried) continue;
        if (open.has(mint) || pendingBuyMints.has(mint)) continue;
        if (state.curves.get(mint)?.complete) continue;
        if (t.realSol < params.probeMinRealSolLamports || t.realSol > params.probeMaxRealSolLamports) continue;
        const w = windowStats(t, slot);
        if (w.buyVol < params.probeMinBuyVolLamports) continue;
        if (w.buyShare < params.probeMinBuyShare) continue;
        if (w.priceChange < params.probeMinPriceChange) continue;
        if (w.buyers < params.probeMinBuyers) continue;
        const score = w.priceChange * w.buyShare;
        if (score > bestScore || (score === bestScore && bestMint !== null && mint < bestMint)) {
          bestScore = score;
          bestMint = mint;
        }
      }
      if (bestMint !== null) {
        const cap = state.maxBuyLamports(bestMint);
        let stake = params.probeStakeLamports;
        const capped = (cap * 9n) / 10n;
        if (stake > capped) stake = capped;
        if (stake >= 15_000_000n && free >= stake + txFee + params.cashReserveLamports) {
          orders.push({
            side: 'buy',
            mint: bestMint,
            quote_lamports: stake,
            max_slippage_bps: params.slippageBps,
          });
          const t = tracks.get(bestMint);
          if (t !== undefined) t.probeTried = true;
          intent.set(bestMint, 'probe');
          lastProbeSlot = slot;
          free -= stake + txFee;
          openSlots -= 1;
        }
      }
    }

    return orders;
  }

  return {
    onBatch,
    distinctMintsTraded(): number {
      return boughtMints.size;
    },
    roundTripsClosed(): number {
      return closedMints.size;
    },
    openKinds(): { core: number; probe: number } {
      let core = 0;
      let probe = 0;
      for (const p of open.values()) {
        if (p.kind === 'core') core += 1;
        else probe += 1;
      }
      return { core, probe };
    },
  };
}
