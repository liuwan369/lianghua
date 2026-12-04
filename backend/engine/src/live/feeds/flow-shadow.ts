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
import { FlowSignalDetector, type FlowSignal } from "./flow-signal.js";
import type { LeadTrade } from "./lead-trades.js";

/** The sets run side by side. Research (40 days, three perp feeds) put the best
 * paper results here; both the three-feed and four-feed sums are recorded so
 * adding Binance spot can be told apart from loosening the threshold (spot adds
 * ~10% of the size, so the same number is an easier gate over four feeds). */
export const FLOW_SETS: readonly { id: string; windowMs: number; minNetBtc: number; spot: boolean }[] = [
  { id: "w200n20", windowMs: 200, minNetBtc: 20, spot: false },
  { id: "w500n30", windowMs: 500, minNetBtc: 30, spot: false },
  { id: "w100n40", windowMs: 100, minNetBtc: 40, spot: false },
  { id: "w500n40", windowMs: 500, minNetBtc: 40, spot: false },
  { id: "w200n30", windowMs: 200, minNetBtc: 30, spot: false },
  // The same gates over four feeds (Binance spot included).
  { id: "w200n20s", windowMs: 200, minNetBtc: 20, spot: true },
  { id: "w500n30s", windowMs: 500, minNetBtc: 30, spot: true },
  { id: "w100n40s", windowMs: 100, minNetBtc: 40, spot: true },
];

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
  /** Filled in at the round's close. */
  askAfter?: number;
  askAfterAtMs?: number;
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
  /** Fair value and edge for a signal, or undefined when they cannot be computed. */
  edgeFor: (row: Pick<FlowShadowRow, "direction" | "leadPrice" | "ask"> & { secondsLeft: number; vol300Bp?: number; openMean60?: number })
    => { fair: number; edge: number } | undefined;
}

/** How long after a signal the ask is sampled again, to estimate whether the
 * order would have filled: the taker hold is 150 ms and matching takes a few
 * hundred more (live median 770 ms). The console compares this ask with the
 * signal's ask + the limit premium. */
export const ASK_AFTER_MS = 600;
/** Rows kept per round across all sources: a quiet round has a handful, a wild
 * one can have hundreds. Beyond this the round stops recording and says so. */
export const MAX_ROWS_PER_ROUND = 400;

export class FlowShadowRecorder {
  private readonly detectors = new Map<string, FlowSignalDetector>();
  private readonly rounds = new Map<string, FlowShadowRound>();
  /** Rounds whose rows were dropped for the cap, so the console can tell. */
  private readonly capped = new Set<string>();
  private readonly pending: { row: FlowShadowRow; dueMs: number }[] = [];
  private droppedRows = 0;

  constructor(private readonly context: FlowShadowContext,
    sets: readonly { id: string; windowMs: number; minNetBtc: number; spot: boolean }[] = FLOW_SETS) {
    for (const set of sets) {
      this.detectors.set(set.id, new FlowSignalDetector({ windowMs: set.windowMs, minNetBtc: set.minNetBtc }));
    }
    this.sets = sets;
  }
  private readonly sets: readonly { id: string; windowMs: number; minNetBtc: number; spot: boolean }[];

  /** Every delivered trade of every feed, in the order the feed gives them. */
  onTrade(trade: LeadTrade, receivedAtUnix: number): void {
    for (const set of this.sets) {
      if (!set.spot && trade.venue === "binance-spot") continue;     // three-feed sets skip spot
      const detector = this.detectors.get(set.id);
      const signal = detector?.push(trade);
      if (signal) this.record(set.id, signal, receivedAtUnix);
    }
    this.sampleDue(trade.tradeTimeMs);
  }

  /** The live 2 bp rule's signal, recorded on the same terms. */
  onLeadSignal(signal: LeadSignal): void {
    const round = this.context.roundAt(signal.receivedAtUnix);
    if (!round) return;
    const row = this.base("lead2bp", round, signal.direction, signal.tradeTimeMs, signal.receivedAtUnix,
      signal.venue, signal.price);
    row.moveBp = signal.moveBp;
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
    this.finish(row, round, undefined, signal.tradeTimeMs);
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
    const stored = this.rounds.get(round.marketId) ?? { marketId: round.marketId, roundId: round.roundId,
      startsAt: round.startsAt, endsAt: round.endsAt, rows: [] };
    this.rounds.set(round.marketId, stored);
    if (stored.rows.length >= MAX_ROWS_PER_ROUND) {
      this.capped.add(round.marketId);
      this.droppedRows += 1;
      return;
    }
    stored.rows.push(row);
    this.pending.push({ row, dueMs: nowMs + ASK_AFTER_MS });
  }

  /** Sample the ask again for rows whose ASK_AFTER_MS has passed. */
  private sampleDue(nowMs: number): void {
    while (this.pending.length && this.pending[0]!.dueMs <= nowMs) {
      const { row } = this.pending.shift()!;
      const asks = this.context.asksFor(row.marketId);
      const ask = asks ? (row.direction === "UP" ? asks.upAsk : asks.downAsk) : undefined;
      if (ask !== undefined) { row.askAfter = ask; row.askAfterAtMs = nowMs; }
    }
  }

  /** The rounds that have ended, with their rows; they leave the recorder. */
  take(nowUnix: number): FlowShadowRound[] {
    const done: FlowShadowRound[] = [];
    for (const [marketId, round] of this.rounds) {
      if (nowUnix < round.endsAt + 1) continue;
      done.push(round);
      this.rounds.delete(marketId);
      this.capped.delete(marketId);
    }
    if (done.length) {
      const keep = new Set(this.rounds.keys());
      for (let k = this.pending.length - 1; k >= 0; k -= 1) {
        if (!keep.has(this.pending[k]!.row.marketId)) this.pending.splice(k, 1);
      }
    }
    return done;
  }

  stats(): { rounds: number; rows: number; capped: number; droppedRows: number; pending: number } {
    let rows = 0;
    for (const round of this.rounds.values()) rows += round.rows.length;
    return { rounds: this.rounds.size, rows, capped: this.capped.size, droppedRows: this.droppedRows,
      pending: this.pending.length };
  }
}
