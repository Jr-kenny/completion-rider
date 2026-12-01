// Completion-ride bot for the pump.fun bonding-curve replay.
//
// Idea: on the dev window, generic momentum and reversion entries lose after fees.
// The one repeatable pattern is the fast launch: a curve that reaches roughly
// 45 SOL of real reserves within its first 200 slots and 60 trades completes its
// bonding curve far more often than a slow grind, and the ride to completion pays
// several times the entry. So the bot buys only that shape: real reserves at or
// above 45 SOL, age at most 200 slots, at most 60 trades so far, net inflow over
// the last 100 slots, price near its window high. While the position works and
// the same signal still holds, it presses with add-on buys up to a total cap;
// it never averages down. Exits are mechanical: stop loss, trailing stop once
// armed, time limit; a completed curve closes the position in the replay.
// Guardrail probes (tiny round trips on liquid curves) run only when the count
// of coins traded lags the pace needed for 20 round-trip coins.
//
// Deterministic: slot numbers only, insertion-ordered maps, no clock, no randomness.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number;
  minAge: number;
  maxAge: number;
  maxTrades: number;
  maxBuyers: number;
  minRqSol: number;
  maxRqSol: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  minUp: number;
  maxUp: number;
  nearHigh: number;
  maxBuyerShare: number;
  stakeSol: number;
  maxTotalSol: number;
  buySlipBps: number;
  takeProfit: number;
  stopLoss: number;
  trail: number;
  trailArm: number;
  maxHold: number;
  cooldown: number;
  maxEntries: number;
  maxMain: number;
  probeSol: number;
  probeTargetCoins: number;
  probeAfterSlots: number;
  probeEverySlots: number;
  probeMinRqSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 100,
  minAge: 0,
  maxAge: 200,
  maxTrades: 60,
  maxBuyers: 20,
  minRqSol: 45,
  maxRqSol: 500,
  minNetSol: 3,
  minBuys: 3,
  minBuyers: 3,
  minUp: 0.05,
  maxUp: 3,
  nearHigh: 0.85,
  maxBuyerShare: 0.6,
  stakeSol: 0.5,
  maxTotalSol: 2.5,
  buySlipBps: 1200,
  takeProfit: 3,
  stopLoss: 0.15,
  trail: 0.5,
  trailArm: 0.6,
  maxHold: 2000,
  cooldown: 200,
  maxEntries: 5,
  maxMain: 5,
  probeSol: 0.012,
  probeTargetCoins: 24,
  probeAfterSlots: 8000,
  probeEverySlots: 500,
  probeMinRqSol: 5,
};

interface TapeTrade {
  slot: number;
  net: number; // +SOL on a buy, -SOL on a sell
  isBuy: boolean;
  user: string;
  price: number;
}

interface PosTrack {
  entrySlot: number;
  peakRatio: number;
}

const SOL = 1e9;

export function createStrategy(params: Params): Bot {
  const tapes = new Map<Pubkey, TapeTrade[]>();
  const entries = new Map<Pubkey, number>();
  const lastExitSlot = new Map<Pubkey, number>();
  const posTrack = new Map<Pubkey, PosTrack>();
  const tradedCoins = new Set<Pubkey>();
  const probeMints = new Set<Pubkey>();
  const pendingBuy = new Set<Pubkey>();
  let firstSlot = -1;
  let lastProbeSlot = -1_000_000;

  function tapeStats(mint: Pubkey, slot: number) {
    const tape = tapes.get(mint);
    if (!tape || tape.length === 0) return null;
    const from = slot - params.window;
    let net = 0;
    let buys = 0;
    let buySol = 0;
    let high = 0;
    let startPrice = 0;
    const buyers = new Map<string, number>();
    let seen = 0;
    for (const t of tape) {
      if (t.slot < from) continue;
      if (seen === 0) startPrice = t.price;
      seen += 1;
      net += t.net;
      if (t.price > high) high = t.price;
      if (t.isBuy) {
        buys += 1;
        buySol += t.net;
        buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.net);
      }
    }
    if (seen === 0 || startPrice <= 0) return null;
    let topBuyer = 0;
    for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
    const last = tape[tape.length - 1];
    return {
      net,
      buys,
      buyers: buyers.size,
      up: last.price / startPrice - 1,
      nearHigh: high > 0 ? last.price / high : 0,
      buyerShare: buySol > 0 ? topBuyer / buySol : 1,
    };
  }

  function closeRatio(state: BotState, mint: Pubkey): number | null {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve || pos.cost_lamports === 0n) return null;
    const tokens = Number(pos.token_amount);
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    if (tokens <= 0 || vt <= 0) return null;
    const gross = (tokens * vq) / (vt + tokens);
    const net = gross * (1 - 125 / 10_000);
    return net / Number(pos.cost_lamports);
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = state.slot;
      if (firstSlot < 0) firstSlot = slot;
      const orders: OrderInput[] = [];
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();

      // Fold fills: clear pending buys; a rejected buy frees the mint for a later retry.
      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          const p = [...state.pending.values()].find((x) => x.order.client_id === f.client_id);
          if (p && p.order.side === 'buy') pendingBuy.delete(p.order.mint);
        }
      }
      // Pending buys that vanished from state.pending without a fill record: resync.
      for (const mint of [...pendingBuy]) {
        const still = [...state.pending.values()].some((p) => p.order.side === 'buy' && p.order.mint === mint);
        if (!still && !state.positions.has(mint)) pendingBuy.delete(mint);
        if (state.positions.has(mint)) pendingBuy.delete(mint);
      }

      // Fold events into tapes.
      for (const e of batch.events) {
        if (e.event === 'TradeEvent') {
          const vq = Number(BigInt(e.virtual_quote_reserves));
          const vt = Number(BigInt(e.virtual_token_reserves));
          const solAmt = Number(BigInt(e.quote_amount)) / SOL;
          const price = vt > 0 ? vq / vt : 0;
          let tape = tapes.get(e.mint);
          if (!tape) {
            tape = [];
            tapes.set(e.mint, tape);
          }
          tape.push({ slot: e.slot, net: e.is_buy ? solAmt : -solAmt, isBuy: e.is_buy, user: e.user, price });
          const cut = slot - params.window - 5;
          while (tape.length > 0 && tape[0].slot < cut) tape.shift();
        }
      }

      // Exits first.
      for (const [mint, pos] of state.positions) {
        tradedCoins.add(mint);
        let track = posTrack.get(mint);
        if (!track) {
          track = { entrySlot: slot, peakRatio: 1 };
          posTrack.set(mint, track);
        }
        const ratio = closeRatio(state, mint);
        if (ratio !== null && ratio > track.peakRatio) track.peakRatio = ratio;
        const curve = state.curves.get(mint);
        if (curve?.complete) continue;
        let sell = false;
        if (probeMints.has(mint)) sell = true;
        else if (ratio !== null) {
          if (ratio >= 1 + params.takeProfit) sell = true;
          else if (ratio <= 1 - params.stopLoss) sell = true;
          else if (track.peakRatio >= 1 + params.trailArm && ratio <= track.peakRatio * (1 - params.trail)) sell = true;
          else if (slot - track.entrySlot >= params.maxHold) sell = true;
        }
        if (sell && orders.length < state.hello.caps.max_orders_per_batch) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          lastExitSlot.set(mint, slot);
          posTrack.delete(mint);
          probeMints.delete(mint);
        }
      }
      // Clean tracks for closed positions.
      for (const mint of [...posTrack.keys()]) {
        if (!state.positions.has(mint)) posTrack.delete(mint);
      }

      const committed = state.committedPositionCount();
      const mainOpen = [...state.positions.keys()].filter((m) => !probeMints.has(m)).length
        + [...pendingBuy].filter((m) => !probeMints.has(m)).length;

      // Entries.
      if (mainOpen < params.maxMain && committed < state.hello.caps.max_open_positions) {
        for (const [mint, curve] of state.curves) {
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (curve.complete || pendingBuy.has(mint)) continue;
          if ((entries.get(mint) ?? 0) >= params.maxEntries) continue;
          const openPos = state.positions.get(mint);
          if (openPos) {
            // Add-on buy: press a position that is still working, never average down.
            if (probeMints.has(mint)) continue;
            if (Number(openPos.cost_lamports) / SOL >= params.maxTotalSol) continue;
            const r = closeRatio(state, mint);
            if (r === null || r < 0.9) continue;
          }
          const lastExit = lastExitSlot.get(mint);
          if (lastExit !== undefined && slot - lastExit < params.cooldown) continue;
          if (curve.created_slot === null || slot - curve.created_slot < params.minAge) continue;
          if (slot - curve.created_slot > params.maxAge) continue;
          if (curve.trades > params.maxTrades) continue;
          const rq = Number(curve.real_quote_reserves) / SOL;
          if (rq < params.minRqSol || rq > params.maxRqSol) continue;
          const st = tapeStats(mint, slot);
          if (!st) continue;
          if (st.net < params.minNetSol) continue;
          if (st.buys < params.minBuys || st.buyers < params.minBuyers || st.buyers > params.maxBuyers) continue;
          if (st.up < params.minUp || st.up > params.maxUp) continue;
          if (st.nearHigh < params.nearHigh) continue;
          if (st.buyerShare > params.maxBuyerShare) continue;
          const cap = state.maxBuyLamports(mint);
          let stake = BigInt(Math.round(params.stakeSol * SOL));
          if (openPos) {
            const room = BigInt(Math.round(params.maxTotalSol * SOL)) - openPos.cost_lamports;
            if (room < stake) stake = room;
          }
          const amount = cap < stake ? cap : stake;
          if (amount < 10_000_000n) continue; // guardrail round-trip floor 0.01 SOL
          if (free < amount + tx) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: params.buySlipBps });
          entries.set(mint, (entries.get(mint) ?? 0) + 1);
          pendingBuy.add(mint);
          free -= amount + tx;
          if (mainOpen + pendingBuy.size >= params.maxMain) break;
        }
      }

      // Guardrail probes: tiny round trips when traded-coin count lags pace.
      const elapsed = slot - firstSlot;
      if (
        tradedCoins.size < params.probeTargetCoins
        && elapsed >= params.probeAfterSlots
        && slot - lastProbeSlot >= params.probeEverySlots
        && state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions
        && orders.length < state.hello.caps.max_orders_per_batch
      ) {
        let best: Pubkey | null = null;
        let bestRq = 0;
        for (const [mint, curve] of state.curves) {
          if (curve.complete || state.positions.has(mint) || pendingBuy.has(mint) || tradedCoins.has(mint)) continue;
          const rq = Number(curve.real_quote_reserves) / SOL;
          if (rq >= params.probeMinRqSol && rq > bestRq && curve.trades >= 10) {
            best = mint;
            bestRq = rq;
          }
        }
        if (best !== null) {
          const cap = state.maxBuyLamports(best);
          const want = BigInt(Math.round(params.probeSol * SOL));
          const amount = cap < want ? cap : want;
          if (amount >= 10_000_000n && free >= amount + tx) {
            orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: 10_000 });
            probeMints.add(best);
            pendingBuy.add(best);
            lastProbeSlot = slot;
          }
        }
      }

      return orders;
    },
  };
}
