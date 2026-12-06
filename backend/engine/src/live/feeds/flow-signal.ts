/** Taker flow signal (user 2026-12-04): the three venues' taker sizes added up
 * by side (a taker buy counts +size, a taker sell -size). A window's net above
 * +minNetBtc is an UP signal, below -minNetBtc a DOWN signal; the same
 * direction does not fire again within COOLDOWN_MS.
 *
 * Research (C:\Users\Administrator\Desktop\lead-signal, 40 days, 10949 rounds,
 * official results, the live gates): the flow picks different rounds rather
 * than beating the 2 bp rule on the same order. On the rounds where it fires
 * first (906-1636 of them, 96-223 ms earlier) its direction is right 56-60% of
 * the time against the 2 bp rule's 53%. On the same live order it is only ~8 ms
 * earlier (0 orders over 50 ms), so this is a different signal source, not a
 * faster one. Below 15 BTC the direction falls under 60% and 40 days turn
 * negative, so MIN_NET_BTC is a floor.
 *
 * Every trade of every venue passes through here, so the hot path allocates
 * nothing: one fixed ring per window, sizes and times in typed arrays, and the
 * net is carried rather than re-summed. Sizes are BTC on all three venues
 * (OKX contracts are converted in the relay), so they add up directly. */
import type { LeadVenue } from "../../platform/contracts.js";
import type { LeadDirection } from "./binance-trades.js";
import type { LeadTrade } from "./lead-trades.js";

/** A net under this made the direction fall below 60% and 40 days go negative:
 * the floor a setting (the custom set, a future live set) may take. */
export const MIN_NET_BTC = 15;
/** The fixed sets recorded for comparison only may go lower (user 2026-12-05:
 * 0.1 s and 0.2 s at 10 and 15 BTC, to see the whole curve in today's market). */
export const OBSERVE_MIN_NET_BTC = 10;
/** Same direction again only after this (one burst is one signal). */
export const COOLDOWN_MS = 1_000;
/** Trades kept per window. At 1000 trades/s a 1 s window holds ~1000; 4096
 * leaves room for a burst and is overwritten in place, never grown. */
const RING = 4096;
/** Longest window accepted, so the ring cannot silently drop a trade. */
export const MAX_WINDOW_MS = 2_000;

export interface FlowParams {
  /** Window in ms over which the net taker size is added up. */
  windowMs: number;
  /** Net BTC (absolute) that fires a signal; at least MIN_NET_BTC. */
  minNetBtc: number;
}

export interface FlowSignal {
  direction: LeadDirection;
  /** The trade that completed the signal. */
  venue: LeadVenue;
  tradeId: string | number;
  /** Venue trade time of that trade (ms): the clock the 2 bp rule is compared on. */
  tradeTimeMs: number;
  price: number;
  /** Net taker size in the window when it fired (signed, BTC). */
  netBtc: number;
  /** Trades in the window then. */
  trades: number;
  /** The completing trade's Tokyo receive time (ms), when it came by the relay. */
  relayRecvMs?: number;
}

/** `floor`: MIN_NET_BTC for anything a setting decides; OBSERVE_MIN_NET_BTC
 * only for the fixed comparison sets (FLOW_SETS). */
export function normalizeFlowParams(input: FlowParams, floor: number = MIN_NET_BTC): FlowParams {
  const { windowMs, minNetBtc } = input;
  if (!Number.isFinite(windowMs) || windowMs <= 0 || windowMs > MAX_WINDOW_MS) {
    throw new Error(`flow windowMs must be in (0, ${MAX_WINDOW_MS}]`);
  }
  if (!Number.isFinite(minNetBtc) || minNetBtc < floor) {
    throw new Error(`flow minNetBtc must be at least ${floor}`);
  }
  return { windowMs, minNetBtc };
}

/** One window and threshold over the three venues' trades, in trade-time order
 * as the relay delivers them (a trade older than the window's start is dropped:
 * it would change a net already reported). */
export class FlowSignalDetector {
  private readonly params: FlowParams;
  private readonly times = new Float64Array(RING);
  private readonly sizes = new Float64Array(RING);
  private head = 0;      // oldest kept
  private next = 0;      // one past newest
  private net = 0;
  private count = 0;
  private lastUpMs = -Infinity;
  private lastDownMs = -Infinity;
  /** Trades dropped for arriving before the window's start, and for a full ring. */
  private lateDrops = 0;
  private ringDrops = 0;

  constructor(params: FlowParams, floor: number = MIN_NET_BTC) { this.params = normalizeFlowParams(params, floor); }

  stats(): { lateDrops: number; ringDrops: number; trades: number; netBtc: number } {
    return { lateDrops: this.lateDrops, ringDrops: this.ringDrops, trades: this.count, netBtc: this.net };
  }

  /** A venue's trade, in trade-time order. Returns the signal it completed. */
  push(trade: LeadTrade & { relayRecvMs?: number }): FlowSignal | undefined {
    const { size, side, tradeTimeMs } = trade;
    if (size === undefined || side === undefined || !(size > 0) || !Number.isFinite(tradeTimeMs)) return undefined;
    // Out of order beyond the window: including it would change a net already
    // acted on. Inside the window it is kept (the three venues interleave).
    const newest = this.count ? this.times[(this.next - 1 + RING) % RING]! : -Infinity;
    if (this.count && tradeTimeMs < newest - this.params.windowMs) { this.lateDrops += 1; return undefined; }
    this.expire(tradeTimeMs);
    if (this.count >= RING) {
      // Full: drop the oldest rather than grow (a 2 s window of 4096 trades).
      this.net -= this.sizes[this.head]!;
      this.head = (this.head + 1) % RING;
      this.count -= 1;
      this.ringDrops += 1;
    }
    const signed = side === "B" ? size : -size;
    this.times[this.next] = tradeTimeMs;
    this.sizes[this.next] = signed;
    this.next = (this.next + 1) % RING;
    this.count += 1;
    this.net += signed;
    const { minNetBtc } = this.params;
    const direction: LeadDirection | undefined = this.net >= minNetBtc ? "UP" : this.net <= -minNetBtc ? "DOWN" : undefined;
    if (direction === undefined) return undefined;
    const last = direction === "UP" ? this.lastUpMs : this.lastDownMs;
    if (tradeTimeMs - last < COOLDOWN_MS) return undefined;
    if (direction === "UP") this.lastUpMs = tradeTimeMs; else this.lastDownMs = tradeTimeMs;
    return { direction, venue: trade.venue, tradeId: trade.id, tradeTimeMs, price: trade.price,
      netBtc: Number(this.net.toFixed(6)), trades: this.count,
      ...(trade.relayRecvMs !== undefined ? { relayRecvMs: trade.relayRecvMs } : {}) };
  }

  private expire(nowMs: number): void {
    const from = nowMs - this.params.windowMs;
    while (this.count && this.times[this.head]! < from) {
      this.net -= this.sizes[this.head]!;
      this.head = (this.head + 1) % RING;
      this.count -= 1;
    }
    if (!this.count) this.net = 0;        // no drift from repeated subtraction
  }
}
