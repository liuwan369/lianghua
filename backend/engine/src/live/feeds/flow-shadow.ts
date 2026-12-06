/** Taker-flow signal recorder (user 2026-12-04): runs several flow parameter
 * sets beside the live 2 bp rule and records every signal. It never places an
 * order and never touches strategy state, so it can run on a live account.
 *
 * Nothing is filtered here. The gates (the 30..265 s window, the open band, the
 * ask range, the regime pause, the edge floor) are RECORDED per signal, not
 * applied: the console then re-filters any way it likes, which is how the
 * optimum for each gate can be read off real signals instead of a replay.
 * Filtering here would throw away exactly the rows that answer "is the pause
 * worth keeping".
 *
 * Both sources are stamped with the venue trade time, the one clock they share
 * (relay delivery adds ~100 ms, so a local clock would mis-order them); the
 * local receive time is kept separately, as that is when an order could go out.
 *
 * Fed from the lead feed's delivered trades, so it sees each trade of each feed
 * once. Memory is bounded: one detector per set, and only the rounds still
 * inside their window hold rows. */
import type { LeadVenue } from "../../platform/contracts.js";
import type { LeadDirection, LeadSignal } from "./binance-trades.js";
import { FlowSignalDetector, MIN_NET_BTC, OBSERVE_MIN_NET_BTC, type FlowSignal } from "./flow-signal.js";
import type { LeadTrade } from "./lead-trades.js";

export interface FlowSet { id: string; windowMs: number; minNetBtc: number }
/** The fixed sets, over all four feeds (the three perps and Binance spot: the
 * user measured four feeds better than three, 2026-12-04). The research's best
 * paper results; a sixth, "custom", comes from the config. */
export const FLOW_SETS: readonly FlowSet[] = [
  { id: "w200n20", windowMs: 200, minNetBtc: 20 },
  { id: "w500n30", windowMs: 500, minNetBtc: 30 },
  { id: "w100n40", windowMs: 100, minNetBtc: 40 },
  { id: "w500n40", windowMs: 500, minNetBtc: 40 },
  { id: "w200n30", windowMs: 200, minNetBtc: 30 },
  // User 2026-12-05: under the research's 15 BTC floor too, recorded only, so
  // the whole curve 10..40 is seen in one run (pick three or four from it).
  { id: "w100n10", windowMs: 100, minNetBtc: 10 },
  { id: "w100n15", windowMs: 100, minNetBtc: 15 },
  { id: "w200n10", windowMs: 200, minNetBtc: 10 },
  { id: "w200n15", windowMs: 200, minNetBtc: 15 },
];
/** The sets a run records: the fixed ones and the config's custom one. */
export function flowSets(custom: { windowMs: number; minNetBtc: number }): FlowSet[] {
  return [...FLOW_SETS, { id: "custom", windowMs: custom.windowMs, minNetBtc: custom.minNetBtc }];
}

/** What the console needs to judge a signal, with no gate applied. */
export interface FlowShadowRow {
  /** Which rule produced it: a FLOW_SETS id, or "lead2bp" for the live rule. */
  source: string;
  marketId: string;
  roundId: string;
  direction: LeadDirection;
  /** Venue trade time (ms): the clock both sources are compared on. */
  tradeTimeMs: number;
  /** Our receive time (unix s): when an order could have gone out. */
  receivedAtUnix: number;
  /** Seconds after the round open, by receive time (the live gate's measure). */
  secSinceOpen: number;
  venue: LeadVenue | string;
  leadPrice: number;
  /** Net taker size in the window (signed BTC) and trades in it; flow only. */
  netBtc?: number;
  windowTrades?: number;
  /** Lead move in bp for the 2 bp rule (signed by its direction). */
  moveBp?: number;
  /** The signal side's ask then, and the other side's. */
  ask?: number;
  otherAsk?: number;
  /** bp from the 60 s pre-open mean, signed by the signal's direction. */
  bandBp?: number;
  /** Recorded, never applied: the regime measures and the fair-value edge. */
  signals300?: number;
  vol300Bp?: number;
  fair?: number;
  edge?: number;
  /** Filled in ASK_AFTER_MS after the signal. */
  askAfter?: number;
  askAfterAtMs?: number;
  /** The delay askAfter was sampled at (ASK_AFTER_MS then; 2026-12-05 on). */
  askAfterMs?: number;
  /** Tokyo's receive time of the signal's trade (ms; unset when it came direct):
   * minus tradeTimeMs, how long the exchange took to push it, i.e. how busy it
   * was (user 2026-12-07, a candidate measure of a wild market). */
  relayRecvMs?: number;
}

export interface FlowShadowRound {
  marketId: string;
  roundId: string;
  startsAt: number;
  endsAt: number;
  rows: FlowShadowRow[];
}

/** What the recorder needs from the engine at a signal's instant. */
export interface FlowShadowContext {
  /** The round holding this receive time, or undefined outside a round. */
  roundAt: (ts: number) => { marketId: string; roundId: string; startsAt: number; endsAt: number } | undefined;
  /** The round's latest asks, as the strategy sees them. */
  asksFor: (marketId: string) => { upAsk?: number; downAsk?: number } | undefined;
  /** The open line (60 s pre-open mean) and the regime measures at a trade
   * time, from the signalling venue's 2 bp detector. Called only when a flow
   * signal fires (~10 us), never per trade. */
  measuresAt?: (venue: string, tradeTimeMs: number) => { openMean60?: number; signals300?: number; vol300Bp?: number } | undefined;
  /** Fair value and edge for a signal, or undefined when they cannot be computed. */
  edgeFor: (row: Pick<FlowShadowRow, "direction" | "leadPrice" | "ask"> & { secondsLeft: number; vol300Bp?: number; openMean60?: number })
    => { fair: number; edge: number } | undefined;
}

/** How long after a signal the ask is sampled again, to estimate whether the
 * order would have filled (the console compares it with ask + the premium).
 * 900 ms (2026-12-05): 2930 live first orders (11-20..11-30) replayed on the
 * London recording, "the ask is still within the limit d ms later" gave a fill
 * rate of 70% at 600 ms, 50% at 900, 40% at 1200, against live's 53%; 900 is
 * also the live reply median (868 ms). Which order fills is barely visible in
 * the book (54% order by order), so this sets the rate's level, nothing more
 * (E:/pm-backup/live/day-1205/calib.py). Rows written before carry 600. */
export const ASK_AFTER_MS = 900;
/** Rows kept per round AND per source. The cap is per source because the 2 bp
 * rule fires hundreds of times in a wild round (London 11-25: 728 rows in two
 * rounds): one shared cap let it crowd the flow rows out of exactly the rounds
 * where the two most need comparing. A flow set fires a few times a round
 * (p99 well under this); the 2 bp rule's first rows, the ones a round's first
 * buy is judged on, are always kept. */
export const MAX_ROWS_PER_ROUND = 200;

export class FlowShadowRecorder {
  private readonly rounds = new Map<string, FlowShadowRound>();
  /** Rounds whose rows were dropped for the cap, so the console can tell. */
  private readonly capped = new Set<string>();
  /** Rows per source per open round, for the per-source cap. */
  private readonly perSource = new Map<string, Map<string, number>>();
  /** Rows waiting for their ask-after sample, oldest first; read from
   * `pendingHead` (no shift, which would copy the queue on every trade). */
  private pending: { row: FlowShadowRow; dueMs: number }[] = [];
  private pendingHead = 0;
  private droppedRows = 0;

  /** The detectors in set order: an array, not a map lookup, on the hot path. */
  private readonly runs: { id: string; detector: FlowSignalDetector }[];

  constructor(private readonly context: FlowShadowContext, sets: readonly FlowSet[] = FLOW_SETS) {
    const ids = new Set<string>();
    this.runs = sets.map(set => {
      if (ids.has(set.id)) throw new Error(`flow set ${set.id} appears twice`);
      ids.add(set.id);
      // The fixed comparison sets may go down to 10 BTC; the custom one comes
      // from a setting and keeps the 15 BTC floor (it was validated there too).
      const floor = set.id === "custom" ? MIN_NET_BTC : OBSERVE_MIN_NET_BTC;
      return { id: set.id, detector: new FlowSignalDetector({ windowMs: set.windowMs, minNetBtc: set.minNetBtc }, floor) };
    });
  }

  /** Every delivered trade of every feed (all four count), in the order the feed gives them. */
  onTrade(trade: LeadTrade & { relayRecvMs?: number }, receivedAtUnix: number): void {
    for (let k = 0; k < this.runs.length; k += 1) {
      const run = this.runs[k]!;
      const signal = run.detector.push(trade);
      if (signal) this.record(run.id, signal, receivedAtUnix);
    }
    if (this.pending.length) this.sampleDue(trade.tradeTimeMs);
  }

  /** The live 2 bp rule's signal, recorded on the same terms. */
  onLeadSignal(signal: LeadSignal): void {
    const round = this.context.roundAt(signal.receivedAtUnix);
    if (!round) return;
    const row = this.base("lead2bp", round, signal.direction, signal.tradeTimeMs, signal.receivedAtUnix,
      signal.venue, signal.price);
    row.moveBp = signal.moveBp;
    if (signal.relayRecvMs !== undefined) row.relayRecvMs = signal.relayRecvMs;
    if (signal.signals300 !== undefined) row.signals300 = signal.signals300;
    if (signal.vol300Bp !== undefined) row.vol300Bp = signal.vol300Bp;
    this.finish(row, round, signal.openMean60, signal.tradeTimeMs);
  }

  private record(source: string, signal: FlowSignal, receivedAtUnix: number): void {
    const round = this.context.roundAt(receivedAtUnix);
    if (!round) return;
    const row = this.base(source, round, signal.direction, signal.tradeTimeMs, receivedAtUnix,
      signal.venue, signal.price);
    row.netBtc = signal.netBtc;
    row.windowTrades = signal.trades;
    if (signal.relayRecvMs !== undefined) row.relayRecvMs = signal.relayRecvMs;
    // Binance spot runs no 2 bp detector: measure on the Binance perp, the
    // same price; the others on their own detector.
    const measures = this.context.measuresAt?.(signal.venue === "binance-spot" ? "binance" : signal.venue, signal.tradeTimeMs);
    if (measures?.signals300 !== undefined) row.signals300 = measures.signals300;
    if (measures?.vol300Bp !== undefined) row.vol300Bp = measures.vol300Bp;
    this.finish(row, round, measures?.openMean60, signal.tradeTimeMs);
  }

  private base(source: string, round: { marketId: string; roundId: string; startsAt: number },
    direction: LeadDirection, tradeTimeMs: number, receivedAtUnix: number,
    venue: LeadVenue | string, leadPrice: number): FlowShadowRow {
    return { source, marketId: round.marketId, roundId: round.roundId, direction, tradeTimeMs,
      receivedAtUnix, secSinceOpen: Number((receivedAtUnix - round.startsAt).toFixed(3)), venue, leadPrice };
  }

  private finish(row: FlowShadowRow, round: { marketId: string; roundId: string; startsAt: number; endsAt: number },
    openMean60: number | undefined, nowMs: number): void {
    const asks = this.context.asksFor(round.marketId);
    if (asks) {
      row.ask = row.direction === "UP" ? asks.upAsk : asks.downAsk;
      row.otherAsk = row.direction === "UP" ? asks.downAsk : asks.upAsk;
    }
    if (openMean60 !== undefined && openMean60 > 0 && row.leadPrice > 0) {
      row.bandBp = Number((Math.log(row.leadPrice / openMean60) * 1e4 * (row.direction === "UP" ? 1 : -1)).toFixed(2));
    }
    const edge = this.context.edgeFor({ direction: row.direction, leadPrice: row.leadPrice, ask: row.ask,
      secondsLeft: round.endsAt - row.receivedAtUnix,
      ...(row.vol300Bp !== undefined ? { vol300Bp: row.vol300Bp } : {}),
      ...(openMean60 !== undefined ? { openMean60 } : {}) });
    if (edge) { row.fair = edge.fair; row.edge = edge.edge; }
    let stored = this.rounds.get(round.marketId);
    if (!stored) {
      stored = { marketId: round.marketId, roundId: round.roundId, startsAt: round.startsAt, endsAt: round.endsAt, rows: [] };
      this.rounds.set(round.marketId, stored);
      this.perSource.set(round.marketId, new Map());
    }
    const counts = this.perSource.get(round.marketId)!;
    const used = counts.get(row.source) ?? 0;
    if (used >= MAX_ROWS_PER_ROUND) {
      this.capped.add(round.marketId);
      this.droppedRows += 1;
      return;
    }
    counts.set(row.source, used + 1);
    stored.rows.push(row);
    this.pending.push({ row, dueMs: nowMs + ASK_AFTER_MS });
  }

  /** Sample the ask again for rows whose ASK_AFTER_MS has passed. */
  private sampleDue(nowMs: number): void {
    while (this.pendingHead < this.pending.length && this.pending[this.pendingHead]!.dueMs <= nowMs) {
      const { row } = this.pending[this.pendingHead]!;
      this.pendingHead += 1;
      const asks = this.context.asksFor(row.marketId);
      const ask = asks ? (row.direction === "UP" ? asks.upAsk : asks.downAsk) : undefined;
      if (ask !== undefined) { row.askAfter = ask; row.askAfterAtMs = nowMs; row.askAfterMs = ASK_AFTER_MS; }
    }
    // Compact once the consumed head is most of the array.
    if (this.pendingHead > 256 && this.pendingHead * 2 > this.pending.length) {
      this.pending = this.pending.slice(this.pendingHead);
      this.pendingHead = 0;
    }
  }

  /** The rounds that have ended, with their rows and whether the cap cut
   * them; they leave the recorder. */
  take(nowUnix: number): (FlowShadowRound & { capped: boolean })[] {
    const done: (FlowShadowRound & { capped: boolean })[] = [];
    for (const [marketId, round] of this.rounds) {
      if (nowUnix < round.endsAt + 1) continue;
      done.push({ ...round, capped: this.capped.has(marketId) });
      this.rounds.delete(marketId);
      this.capped.delete(marketId);
      this.perSource.delete(marketId);
    }
    if (done.length) {
      const keep = new Set(this.rounds.keys());
      this.pending = this.pending.slice(this.pendingHead).filter(item => keep.has(item.row.marketId));
      this.pendingHead = 0;
    }
    return done;
  }

  stats(): { rounds: number; rows: number; capped: number; droppedRows: number; pending: number } {
    let rows = 0;
    for (const round of this.rounds.values()) rows += round.rows.length;
    return { rounds: this.rounds.size, rows, capped: this.capped.size, droppedRows: this.droppedRows,
      pending: this.pending.length - this.pendingHead };
  }
}

/** The official winner of an ended round, from Gamma's closed listing
 * (`outcomePrices` "1"/"0" against `outcomes`), or undefined while it is not
 * resolved yet. The same source the console's official results come from. */
export function gammaWinner(row: Record<string, unknown> | undefined): "UP" | "DOWN" | undefined {
  if (!row || row.closed !== true) return undefined;
  const parse = (value: unknown): unknown => typeof value === "string" ? JSON.parse(value) : value;
  let outcomes: unknown, prices: unknown;
  try { outcomes = parse(row.outcomes); prices = parse(row.outcomePrices); } catch { return undefined; }
  if (!Array.isArray(outcomes) || !Array.isArray(prices) || outcomes.length !== 2 || prices.length !== 2) return undefined;
  const won = prices.findIndex(price => String(price) === "1");
  if (won < 0 || prices.findIndex(price => String(price) === "0") !== 1 - won) return undefined;
  const name = String(outcomes[won]).toLowerCase();
  return name === "up" || name === "yes" ? "UP" : name === "down" || name === "no" ? "DOWN" : undefined;
}

/** Holds ended rounds until their official result is known, then hands them
 * on with it. Asks once a round per ASK_EVERY_MS, gives up after GIVE_UP_MS
 * (written without a winner, so the console can tell it was unknown, not
 * lost). Never more than one request in flight. */
export class FlowResultQueue {
  static readonly ASK_EVERY_MS = 30_000;
  static readonly GIVE_UP_MS = 30 * 60_000;
  private readonly waiting: { round: FlowShadowRound & { capped: boolean }; since: number; askedAt: number }[] = [];
  private busy = false;

  constructor(private readonly lookup: (marketId: string) => Promise<Record<string, unknown> | undefined>,
    private readonly write: (round: FlowShadowRound & { capped: boolean }, winner: "UP" | "DOWN" | null) => void) {}

  add(round: FlowShadowRound & { capped: boolean }, nowMs: number): void {
    this.waiting.push({ round, since: nowMs, askedAt: -Infinity });
  }

  get size(): number { return this.waiting.length; }

  /** Call often (the strategy timer); does at most one lookup at a time. */
  poll(nowMs: number): void {
    if (this.busy) return;
    const index = this.waiting.findIndex(item => nowMs - item.askedAt >= FlowResultQueue.ASK_EVERY_MS);
    if (index < 0) return;
    const item = this.waiting[index]!;
    if (nowMs - item.since >= FlowResultQueue.GIVE_UP_MS) {
      this.waiting.splice(index, 1);
      this.write(item.round, null);
      return;
    }
    item.askedAt = nowMs;
    this.busy = true;
    this.lookup(item.round.marketId).then(row => {
      const winner = gammaWinner(row);
      if (winner === undefined) return;
      const at = this.waiting.indexOf(item);
      if (at >= 0) this.waiting.splice(at, 1);
      this.write(item.round, winner);
    }, () => { /* Retried on a later poll. */ }).finally(() => { this.busy = false; });
  }

  /** Shutdown: every round still waiting is written without a winner. */
  flush(): void {
    for (const item of this.waiting.splice(0)) this.write(item.round, null);
  }
}
