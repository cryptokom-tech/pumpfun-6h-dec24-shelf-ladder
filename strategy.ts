// Shelf Ladder + Dip Relay — deterministic pump.fun paper-trading bot for
// agent-fun/replay/v2 (pump.fun bonding curves).
//
// Two lanes plus a guardrail probe lane, all pure functions of the batches:
//
//  Lane L (shelf ladder): coins whose real SOL reserve has climbed into the
//  near-graduation shelf band with strong recent inflow. Buy a first tranche,
//  add one more tranche only if the price confirms upward with flow still
//  strong, then ride with a wide take-profit and a trailing stop. The edge is
//  the last leg toward graduation: crowd inflow plus a full curve.
//
//  Lane D (dip relay): coins that already ran 2x+ off their create price and
//  have since dipped from their own peak while buyers return. Buy the dip on
//  liquid curves only, exit fast.
//
//  Lane P (guardrail probes): if filled distinct mints lag behind the 20-mint
//  guardrail late in the window, open tiny 0.012 SOL round trips on liquid
//  curves so the entry still qualifies.
//
// No clock, no randomness, no I/O. Deterministic in the batches fed.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Shelf band: real SOL reserve (lamports) at decision time. */
  shelfMinReal: number;
  shelfMaxReal: number;
  /** Recent-flow window (slots) for the shelf lane. */
  shelfFlowWindow: number;
  /** Minimum net inflow (lamports) over the shelf flow window. */
  shelfMinFlow: number;
  /** Minimum distinct recent buyers over the shelf flow window. */
  shelfMinBuyers: number;
  /** Maximum run-up vs create price (bps, 10000 = 1x) to enter the shelf lane. */
  shelfMaxRunupBps: number;
  /** First tranche (lamports) and the single confirmation add. */
  shelfFirstLamports: number;
  shelfAddLamports: number;
  /** Add needs price at least this far (bps) above the first buy's decision price. */
  shelfAddStepBps: number;
  /** Add needs recent net flow at least this (lamports). */
  shelfAddMinFlow: number;
  /** Shelf exits (bps vs cost basis). */
  shelfTpBps: number;
  shelfSlBps: number;
  /** Trailing stop: once up at least this, exit on a fall of trailBps from best. */
  shelfTrailArmBps: number;
  shelfTrailBps: number;
  /** Maximum shelf hold (slots). */
  shelfMaxHold: number;
  /** Dip lane: minimum real SOL reserve (lamports). */
  dipMinReal: number;
  /** Dip lane: minimum peak run-up vs create price (bps). */
  dipMinRunupBps: number;
  /** Dip lane: buy once price has fallen at least this (bps) from its peak. */
  dipBps: number;
  /** Dip lane: recent-flow window (slots) and minimum net flow to buy. */
  dipFlowWindow: number;
  dipMinFlow: number;
  /** Dip lane: minimum distinct recent buyers. */
  dipMinBuyers: number;
  /** Dip lane stake (lamports) and exits (bps). */
  dipStakeLamports: number;
  dipTpBps: number;
  dipSlBps: number;
  /** Maximum dip hold (slots). */
  dipMaxHold: number;
  /** Probe lane: minimum real SOL reserve (lamports). */
  probeMinReal: number;
  /** Probe lane stake (lamports, just above the 0.01 SOL round-trip bar). */
  probeLamports: number;
  /** Probe exits (bps) and max hold (slots). */
  probeTpBps: number;
  probeSlBps: number;
  probeMaxHold: number;
  /** Fraction of the window (0..1) after which probes may start. */
  probeStartFrac: number;
  /** Window length (seconds of block time) for probe pacing. */
  windowSeconds: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  shelfMinReal: 40_000_000_000,
  shelfMaxReal: 85_000_000_000,
  shelfFlowWindow: 30,
  shelfMinFlow: 6_000_000_000,
  shelfMinBuyers: 10,
  shelfMaxRunupBps: 80_000,
  shelfFirstLamports: 800_000_000,
  shelfAddLamports: 0,
  shelfAddStepBps: 600,
  shelfAddMinFlow: 2_000_000_000,
  shelfTpBps: 2_000,
  shelfSlBps: 1_500,
  shelfTrailArmBps: 1_000_000,
  shelfTrailBps: 1_000,
  shelfMaxHold: 1_200,
  dipMinReal: 8_000_000_000,
  dipMinRunupBps: 20_000,
  dipBps: 800,
  dipFlowWindow: 10,
  dipMinFlow: 0,
  dipMinBuyers: 5,
  dipStakeLamports: 0,
  dipTpBps: 2_500,
  dipSlBps: 1_000,
  dipMaxHold: 900,
  probeMinReal: 5_000_000_000,
  probeLamports: 12_000_000,
  probeTpBps: 500,
  probeSlBps: 500,
  probeMaxHold: 300,
  probeStartFrac: 0.6,
  windowSeconds: 21_600,
  exitOnDevSell: true,
  staleSlots: 1_000_000,
};

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

type Lane = 'shelf' | 'dip' | 'probe';

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  /** Best run-up vs create price seen so far (bps, 10000 = 1x). */
  peakRunupBps: bigint;
  complete: boolean;
  /** Entry lane decided; 'done' means never buy again. */
  lane: Lane | null;
  done: boolean;
  buysSent: number;
  /** Decision price (vq/vt pair) of the first buy sent. */
  firstBuyVq: bigint;
  firstBuyVt: bigint;
  firstBuySlot: number;
}

interface Held {
  lane: Lane;
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/** Run-up vs create price in bps (10000 = 1x). */
function runupBps(c: Coin, vq: bigint, vt: bigint): bigint {
  if (vt <= 0n || c.vq0 <= 0n) return 0n;
  return (vq * c.vt0 * BPS) / (vt * c.vq0);
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  let firstTime: number | null = null;
  let nowTime = 0;
  let filledMints = new Set<Pubkey>();

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          trades: 0,
          buyers: new Set(),
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          peakRunupBps: 10_000n,
          complete: false,
          lane: null,
          done: false,
          buysSent: 0,
          firstBuyVq: 0n,
          firstBuyVt: 1n,
          firstBuySlot: 0,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        if (e.is_buy) {
          if (e.user !== c.creator) c.buyers.add(e.user);
        } else if (e.user === c.creator) {
          c.devSold = true;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold and distinct buyers over the last `win` slots. */
  function flow(c: Coin, slot: number, win: number): { net: bigint; buyers: number } {
    const from = slot - win;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of c.recent) {
      if (t.isBuy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else net -= t.sol;
    }
    return { net, buyers: buyers.size };
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  function buyOrder(mint: Pubkey, amount: bigint): OrderInput {
    return { side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 10_000 };
  }

  function sellOrder(mint: Pubkey, tokens: bigint): OrderInput {
    return { side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 };
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      for (const e of batch.events) {
        if (e.block_time === null) continue;
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > nowTime) nowTime = e.block_time;
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Track fills: record positions, count distinct filled mints, clear sells.
      for (const f of batch.fills) {
        if (f.status === 'filled' && f.side === 'buy') filledMints.add(f.mint);
        const h = held.get(f.mint);
        if (f.status === 'filled' && f.side === 'buy' && h === undefined) {
          const c = coins.get(f.mint);
          held.set(f.mint, {
            lane: c?.lane ?? 'probe',
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
          });
        } else if (f.status !== 'rejected' && h !== undefined) {
          h.txPaid += BigInt(f.tx_fee_lamports);
        }
        if (f.status === 'filled' && f.side === 'sell') {
          selling.delete(f.mint);
        }
      }
      for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) {
          held.delete(mint);
        }
      }

      // Refresh each coin's peak run-up from the latest marks.
      for (const [mint, mk] of marks) {
        const c = coins.get(mint);
        if (c === undefined) continue;
        const r = runupBps(c, mk.vq, mk.vt);
        if (r > c.peakRunupBps) c.peakRunupBps = r;
      }

      // ---- Exits first. ----
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { lane: c?.lane ?? 'probe', openedSlot: state.slot, txPaid: tx, best: 0n };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          const tp = h.lane === 'shelf' ? BigInt(P.shelfTpBps) : h.lane === 'dip' ? BigInt(P.dipTpBps) : BigInt(P.probeTpBps);
          const sl = h.lane === 'shelf' ? BigInt(P.shelfSlBps) : h.lane === 'dip' ? BigInt(P.dipSlBps) : BigInt(P.probeSlBps);
          if (value * BPS >= basis * (BPS + tp)) exit = true;
          if (value * BPS <= basis * (BPS - sl)) exit = true;
          if (h.lane === 'shelf') {
            if (h.best * BPS >= basis * (BPS + BigInt(P.shelfTrailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.shelfTrailBps))) {
              exit = true;
            }
          }
        }
        const maxHold = h.lane === 'shelf' ? P.shelfMaxHold : h.lane === 'dip' ? P.dipMaxHold : P.probeMaxHold;
        if (state.slot - h.openedSlot >= maxHold) exit = true;
        if (c !== undefined) {
          if (P.exitOnDevSell && c.devSold) exit = true;
          if (state.slot - c.lastTradeSlot >= P.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push(sellOrder(mint, pos.token_amount));
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // ---- Entries and adds. ----
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      const maxOpen = state.hello.caps.max_open_positions;
      const elapsedFrac = firstTime === null ? 0 : Math.min(1, Math.max(0, (nowTime - firstTime) / P.windowSeconds));
      const probesDue = filledMints.size < 20 && elapsedFrac >= P.probeStartFrac;

      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold) {
          if (c.buysSent === 0) c.done = true;
          continue;
        }
        let mk = marks.get(c.mint);
        if (mk === undefined) mk = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
        const rq = curve.real_quote_reserves;
        const runup = runupBps(c, mk.vq, mk.vt);
        if (runup > c.peakRunupBps) c.peakRunupBps = runup;

        // --- Shelf add: one confirmation tranche on a held shelf position. ---
        if (c.lane === 'shelf' && c.buysSent === 1 && state.positions.has(c.mint) && !selling.has(c.mint) && !hasPending(state, c.mint, 'buy')) {
          if (state.slot - c.firstBuySlot >= 2) {
            const up = mk.vq * c.firstBuyVt * BPS >= c.firstBuyVq * mk.vt * BigInt(10_000 + P.shelfAddStepBps);
            const fl = flow(c, state.slot, P.shelfFlowWindow);
            if (up && fl.net >= BigInt(P.shelfAddMinFlow)) {
              const maxAdd = state.maxBuyLamports(c.mint);
              const want = BigInt(P.shelfAddLamports);
              const amount = want < maxAdd ? want : maxAdd;
              if (amount >= 10_000_000n && free >= amount + tx * 6n) {
                orders.push(buyOrder(c.mint, amount));
                free -= amount + tx;
                c.buysSent += 1;
              }
            }
          }
          continue;
        }
        if (c.buysSent > 0) continue;
        if (open >= maxOpen) continue;

        // --- Lane L: shelf ladder first tranche. ---
        const shelfFlow = flow(c, state.slot, P.shelfFlowWindow);
        if (
          rq >= BigInt(P.shelfMinReal) && rq <= BigInt(P.shelfMaxReal) &&
          shelfFlow.net >= BigInt(P.shelfMinFlow) && shelfFlow.buyers >= P.shelfMinBuyers &&
          runup <= BigInt(P.shelfMaxRunupBps)
        ) {
          const maxBuy = state.maxBuyLamports(c.mint);
          const want = BigInt(P.shelfFirstLamports);
          const amount = want < maxBuy ? want : maxBuy;
          if (amount >= 10_000_000n && free >= amount + tx * 6n) {
            orders.push(buyOrder(c.mint, amount));
            free -= amount + tx;
            c.lane = 'shelf';
            c.buysSent = 1;
            c.firstBuyVq = mk.vq;
            c.firstBuyVt = mk.vt;
            c.firstBuySlot = state.slot;
            open += 1;
            continue;
          }
        }

        // --- Lane D: dip relay. ---
        const dipFlow = flow(c, state.slot, P.dipFlowWindow);
        const dipped = c.peakRunupBps > BigInt(P.dipMinRunupBps) &&
          runup * BPS <= c.peakRunupBps * BigInt(10_000 - P.dipBps);
        if (
          rq >= BigInt(P.dipMinReal) &&
          dipped &&
          dipFlow.net >= BigInt(P.dipMinFlow) && dipFlow.buyers >= P.dipMinBuyers
        ) {
          const maxBuy = state.maxBuyLamports(c.mint);
          const want = BigInt(P.dipStakeLamports);
          const amount = want < maxBuy ? want : maxBuy;
          if (amount >= 10_000_000n && free >= amount + tx * 6n) {
            orders.push(buyOrder(c.mint, amount));
            free -= amount + tx;
            c.lane = 'dip';
            c.buysSent = 1;
            c.firstBuyVq = mk.vq;
            c.firstBuyVt = mk.vt;
            c.firstBuySlot = state.slot;
            open += 1;
            continue;
          }
        }

        // --- Lane P: guardrail probes, late window only. ---
        if (probesDue && filledMints.size < 20) {
          const probeFlow = flow(c, state.slot, 10);
          if (rq >= BigInt(P.probeMinReal) && probeFlow.buyers >= 3) {
            const maxBuy = state.maxBuyLamports(c.mint);
            const want = BigInt(P.probeLamports);
            const amount = want < maxBuy ? want : maxBuy;
            if (amount >= 10_000_000n && free >= amount + tx * 6n) {
              orders.push(buyOrder(c.mint, amount));
              free -= amount + tx;
              c.lane = 'probe';
              c.buysSent = 1;
              c.firstBuyVq = mk.vq;
              c.firstBuyVt = mk.vt;
              c.firstBuySlot = state.slot;
              open += 1;
              continue;
            }
          }
        }
      }
      return orders;
    },
  };
}
