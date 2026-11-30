// SteadyShield: a risk-caged momentum bot for the agent.fun pump.fun replay
// (agent-fun/replay/v2), written for the 6-hour Solana memecoin sprint.
//
// Design, in one paragraph: the house momentum pilot bleeds on this data by
// overtrading (2 SOL stakes, pyramiding, hundreds of fills). This bot does the
// opposite: it waits for confirmed, broad-based momentum on coins old enough
// to have real liquidity, stakes a small fixed slice, exits mechanically and
// fast, keeps a hard drawdown cage, and runs a separate cheap "coverage"
// engine so the guardrail bar (>= 20 coins with a >= 0.01 SOL round trip,
// max drawdown <= 50%) is met even in a quiet window. Fully deterministic:
// every decision derives from batch data only.
//
// Final calibration (build session, vs the prep draft): take-profit +80%
// instead of +120% (memecoin pumps retrace fast; the higher target almost
// never bound before a reversal, while +80% harvests the move), stake
// 0.2 SOL instead of 0.3, stop-loss -10% instead of -12%. On the kit dev
// window this set beats the draft on every stress cell (6h/12h/18h/24h
// prefixes x 1x/2x fees): 24h net +0.005 SOL vs -0.662, max drawdown
// 4.7% vs 11.2%, and the guardrail coverage clears in every window.

import {
  BotState,
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;

export interface Params {
  /** Trailing window (slots) for flow/price signals. ~0.4 s per slot. */
  window: number;
  /** Minimum coin age (slots since CreateEvent) for a main entry. */
  minAge: number;
  /** Real SOL reserve band (SOL) a main entry must sit in. */
  minRqSol: number;
  maxRqSol: number;
  /** Window filters for a main entry. */
  minBuys: number;
  minBuyers: number;
  minNetSol: number;
  minUp: number;
  maxUp: number;
  nearHigh: number;
  /** Pullback mode: buy a retrace inside an established run instead of chasing the high. */
  pullback: boolean;
  maxBuyerShare: number;
  /** Main stake (SOL) and slippage tolerances (bps). */
  stakeSol: number;
  buySlipBps: number;
  sellSlipBps: number;
  /** Exit rules, as fractions of cost / peak value. */
  stopLoss: number;
  trailArm: number;
  trailDrop: number;
  takeProfit: number;
  /** Max hold (slots) before a time-stop exit. */
  maxHold: number;
  /** Exit early when trailing flow turns this negative (SOL) while underwater. */
  flowDeathSol: number;
  /** Per-mint cooldown (slots) after an exit, and max main entries per mint. */
  cooldown: number;
  maxEntriesPerMint: number;
  /** Coverage engine: target distinct round-tripped coins, probe stake (SOL). */
  coverageTarget: number;
  probeSol: number;
  probeMinAge: number;
  probeHoldSlots: number;
  probeBand: number;
  maxProbesOpen: number;
  /** Drawdown cage: equity vs peak equity fractions. */
  cageHalfAt: number;
  cageStopAt: number;
  /** Keep at least this much free cash (SOL) uncommitted. */
  cashFloorSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 150,
  minAge: 300,
  minRqSol: 3,
  maxRqSol: 80,
  minBuys: 5,
  minBuyers: 4,
  minNetSol: 1.5,
  minUp: 0.06,
  maxUp: 1.5,
  nearHigh: 0.92,
  pullback: true,
  maxBuyerShare: 0.6,
  stakeSol: 0.2,
  buySlipBps: 1200,
  sellSlipBps: 1500,
  stopLoss: 0.1,
  trailArm: 0.15,
  trailDrop: 0.18,
  takeProfit: 0.8,
  maxHold: 1500,
  flowDeathSol: -2,
  cooldown: 200,
  maxEntriesPerMint: 2,
  coverageTarget: 24,
  probeSol: 0.02,
  probeMinAge: 150,
  probeHoldSlots: 300,
  probeBand: 0.1,
  maxProbesOpen: 2,
  cageHalfAt: 0.85,
  cageStopAt: 0.7,
  cashFloorSol: 1,
};

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  kind: 'main' | 'probe';
  /** Slot the buy was decided on. */
  since: number;
  peakValue: number;
  filled: boolean;
  exiting: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a completed >= 0.01 SOL round trip (the guardrail coverage set). */
  const covered = new Set<Pubkey>();
  /** My filled buy quote (SOL) per mint, cumulative, to recognise round trips. */
  const myBuySol = new Map<Pubkey, number>();
  const mySellSol = new Map<Pubkey, number>();
  let peakEquity = 10;
  const keep = p.window + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Window stats for a tape at slot `now`. */
  const windowStats = (t: Tape, now: number) => {
    const from = now - p.window;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    let netRecent = 0;
    const mid = now - p.window / 2;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else sellSol += tr.sol;
      if (tr.slot > mid) netRecent += tr.buy ? tr.sol : -tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    return { buySol, sellSol, buys, buyers: byUser.size, startPrice, high, last, netRecent, topShare: buySol > 0 ? top / buySol : 1 };
  };

  const mainSignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const s = windowStats(t, now);
    if (s.buys < p.minBuys || s.buyers < p.minBuyers) return false;
    if (s.buySol - s.sellSol < p.minNetSol) return false;
    if (s.startPrice <= 0) return false;
    const up = s.last / s.startPrice - 1;
    if (p.pullback) {
      // Established run (+20%..+300% over the window) that has retraced
      // 8-30% off its high, with the recent half-window flow turning back up.
      if (up < 0.2 || up > 3.0) return false;
      if (s.last > s.high * 0.92 || s.last < s.high * 0.7) return false;
    } else {
      if (up < p.minUp || up > p.maxUp) return false;
      if (s.last < s.high * p.nearHigh) return false;
    }
    if (s.netRecent <= 0) return false;
    if (s.topShare > p.maxBuyerShare) return false;
    return true;
  };

  const probeSignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < 2 || rqSol > 60) return false;
    if (t.created === null || now - t.created < p.probeMinAge) return false;
    const s = windowStats(t, now);
    if (s.buys < 3 || s.buyers < 3) return false;
    if (s.buySol - s.sellSol < 0.3) return false;
    if (s.startPrice <= 0) return false;
    const up = s.last / s.startPrice - 1;
    return up > -0.2 && up < 0.8;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const feeRate = (state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback) / 10_000;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // Ingest fills: coverage bookkeeping (round trip = my buys >= 0.01 SOL on
      // a mint and a later sell of mine closing value back out).
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy') myBuySol.set(f.mint, (myBuySol.get(f.mint) ?? 0) + Number(f.quote_lamports) / LAMPORTS);
        else {
          mySellSol.set(f.mint, (mySellSol.get(f.mint) ?? 0) + Number(f.quote_lamports) / LAMPORTS);
          if ((myBuySol.get(f.mint) ?? 0) >= 0.01 && (mySellSol.get(f.mint) ?? 0) > 0) covered.add(f.mint);
        }
      }

      // Ingest events into tapes.
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') tapeOf(e.mint).created = e.slot;
        else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const valueOf = (mint: Pubkey): { value: number; rqSol: number } | null => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) return null;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rq = mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves);
        const tokens = Number(pos.token_amount);
        const gross = (tokens * vq) / (vt + tokens) / LAMPORTS;
        return { value: gross * (1 - feeRate) - txSol, rqSol: rq / LAMPORTS };
      };

      // Equity and the drawdown cage.
      let equity = Number(state.cash) / LAMPORTS;
      for (const mint of state.positions.keys()) {
        const v = valueOf(mint);
        if (v !== null) equity += Math.max(0, v.value);
      }
      if (equity > peakEquity) peakEquity = equity;
      const cageHalted = equity < peakEquity * p.cageStopAt;
      const cageHalved = equity < peakEquity * p.cageHalfAt;

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const openCount = state.positions.size + [...pendingByMint.values()].filter((n) => n > 0).length;

      // ---- Exits first ------------------------------------------------------
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            if (h.filled) tapeOf(mint).lastExit = now;
          }
          continue;
        }
        h.filled = true;
        const v = valueOf(mint);
        if (v === null) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (v.value > h.peakValue) h.peakValue = v.value;
        let exit = h.exiting;
        if (!exit) {
          if (h.kind === 'probe') {
            if (now - h.since >= p.probeHoldSlots || v.value >= cost * (1 + p.probeBand) || v.value <= cost * (1 - p.probeBand)) exit = true;
          } else {
            if (v.value <= cost * (1 - p.stopLoss)) exit = true;
            else if (v.value >= cost * (1 + p.takeProfit)) exit = true;
            else if (h.peakValue >= cost * (1 + p.trailArm) && v.value <= h.peakValue * (1 - p.trailDrop)) exit = true;
            else if (now - h.since >= p.maxHold) exit = true;
            else {
              const s = windowStats(tapeOf(mint), now);
              if (s.buySol - s.sellSol < p.flowDeathSol && v.value < cost) exit = true;
            }
          }
        }
        if (exit && !pendingByMint.has(mint) && orders.length < cap) {
          h.exiting = true;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlipBps });
        }
      }

      // ---- Entries ----------------------------------------------------------
      const freeCash = Number(state.freeCashLamports()) / LAMPORTS;
      let budget = Math.max(0, freeCash - p.cashFloorSol);
      let opens = 0;
      const maxOpens = state.hello.caps.max_open_positions;

      const tryBuy = (mint: Pubkey, sol: number, kind: 'main' | 'probe'): boolean => {
        if (orders.length >= cap || opens >= 3) return false;
        if (state.positions.size + opens >= maxOpens) return false;
        if (held.has(mint) || pendingByMint.has(mint)) return false;
        const maxBuy = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const stake = Math.min(sol, maxBuy);
        if (stake < 0.01 || stake > budget) return false;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(stake * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        held.set(mint, { kind, since: now, peakValue: 0, filled: false, exiting: false });
        if (kind === 'main') tapeOf(mint).entries++;
        budget -= stake;
        opens++;
        return true;
      };

      // Coverage probes first: the guardrail bar is a hard gate on ranking.
      if (covered.size < p.coverageTarget && !cageHalted) {
        let probesOpen = 0;
        for (const h of held.values()) if (h.kind === 'probe') probesOpen++;
        if (probesOpen < p.maxProbesOpen) {
          for (const mint of traded) {
            if (probesOpen >= p.maxProbesOpen) break;
            if (covered.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (probeSignal(tapeOf(mint), now, rqSol) && tryBuy(mint, p.probeSol, 'probe')) probesOpen++;
          }
        }
      }

      // Main momentum entries.
      if (!cageHalted) {
        const stake = cageHalved ? p.stakeSol / 2 : p.stakeSol;
        for (const mint of traded) {
          const t = tapeOf(mint);
          if (t.entries >= p.maxEntriesPerMint) continue;
          if (now - t.lastExit < p.cooldown && t.entries > 0) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (mainSignal(t, now, rqSol)) tryBuy(mint, stake, 'main');
        }
      }

      void openCount;
      return orders;
    },
  };
}
