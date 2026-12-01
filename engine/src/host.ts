/**
 * S7: the engine side of the runtime protocol (PRD §7.6, `shared/messages.ts`).
 *
 * `EngineHost` owns one `Sim` and turns UI messages into sim actions and sim
 * state into outgoing messages. It has no Worker APIs in it: the caller supplies
 * `post`, a clock and a timer, so the same code runs in the Web Worker
 * (`worker.ts`) and in Node tests with a fake clock.
 *
 * Timing: a real-time loop wakes ~60×/s and runs as many fixed 0.1 s steps as
 * real time × playback speed allows (10 steps/s at 1×, 40 at 4×). Playback speed
 * never changes the step size, so a run is identical in sim time however the
 * wakes fall. A slow frame can't snowball: at most MAX_STEPS_PER_WAKE steps run
 * per wake and the rest of that backlog is dropped.
 */
import {
  METRICS_INTERVAL_SEC,
  SIM_DT,
  STATS_INTERVAL_SEC,
  TICK_FLAG_BRAKING,
  TICK_FLAG_STOPPED,
  TICK_FLAG_YIELDING,
  TICK_STRIDE,
  withVehicleCode,
  writeTickCar,
  type EngineToUI,
  type LoadMessage,
  type Metrics,
  type UIToEngine,
} from '@shared/messages.js';
import { loadNetwork } from './network.js';
import { scoreNodes, scoreRuns, summarize } from './score.js';
import { Sim } from './sim.js';
import { computeStats } from './stats.js';
import { currentPath } from './traffic.js';
import { vehicleCode } from './vehicles.js';

/** How the host talks to the outside world. */
export interface HostIO {
  /** Send a message; `transfer` lists buffers to hand over rather than copy. */
  post(message: EngineToUI, transfer: ArrayBuffer[]): void;
  /** Milliseconds, monotonic (e.g. `performance.now()`). */
  now(): number;
  /** Run `fn` after about `ms` milliseconds; returns a handle for `cancel`. */
  schedule(fn: () => void, ms: number): unknown;
  cancel(handle: unknown): void;
}

/** Real-time wake interval (ms). */
export const WAKE_MS = 1000 / 60;
/** Most steps run in one wake (2 s of sim at 4× and 60 wakes/s is ~0.67 steps/wake normally). */
export const MAX_STEPS_PER_WAKE = 20;
/** Most steps a `skip` runs before yielding to the event loop... */
export const SKIP_SLICE_STEPS = 300;
/** ...or this many real milliseconds, whichever comes first (a slice always runs at least one step). */
export const SKIP_SLICE_MS = 30;
/** Real ms between skip slices: lets queued messages (pause, load, ...) run in between. */
export const SKIP_YIELD_MS = 1;
/** Deceleration harder than this sets the braking flag (m/s²). */
export const BRAKING_ACCEL = -0.5;
/** Below this speed the stopped flag is set (m/s). */
export const STOPPED_FLAG_SPEED = 0.1;

const STATS_EVERY = Math.round(STATS_INTERVAL_SEC / SIM_DT);
const METRICS_EVERY = Math.round(METRICS_INTERVAL_SEC / SIM_DT);

export class EngineHost {
  private sim: Sim | null = null;
  /** The unedited layout, stepped in lockstep with `sim` for scoring (when the UI sends one). */
  private baseline: Sim | null = null;
  private last: LoadMessage | null = null;
  private running = false;
  private multiplier = 1;
  private timer: unknown = null;
  private lastWake = 0;
  /** Sim seconds owed to real time but not yet stepped. */
  private owed = 0;
  /**
   * Pending `skip`s, in arrival order, as steps still to run. The head is the
   * one in flight. Skips run in slices on `skipTimer` so the worker keeps
   * answering messages; playback never steps while any are pending.
   */
  private skipQueue: number[] = [];
  private skipTimer: unknown = null;

  constructor(private readonly io: HostIO) {}

  /** Handle one message from the UI. Never throws: failures become `error` messages. */
  handle(msg: UIToEngine): void {
    try {
      switch (msg.type) {
        case 'load': return this.load(msg);
        case 'run': return this.run();
        case 'pause': return this.pause();
        case 'setSpeed': this.multiplier = msg.multiplier; return;
        case 'skip': return this.skip(msg.simSeconds);
        case 'reset': if (this.last) this.load(this.last); return;
        default: this.fail(`unknown message type ${JSON.stringify((msg as { type?: unknown }).type)}`);
      }
    } catch (err) {
      this.fail(err instanceof Error ? err.message : String(err));
    }
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** The baseline (unedited layout) simulation, if one was loaded. */
  get baselineSim(): Sim | null {
    return this.baseline;
  }

  /** The current simulation, for tests and debugging. */
  get current(): Sim | null {
    return this.sim;
  }

  /** True while a `skip` is still running (or queued). */
  get isSkipping(): boolean {
    return this.skipQueue.length > 0;
  }

  private load(msg: LoadMessage): void {
    this.pause();
    this.cancelSkips();
    this.sim = null;
    this.baseline = null;
    const net = loadNetwork(msg.network);
    let baseNet = null;
    try {
      baseNet = msg.baseline ? loadNetwork(msg.baseline) : null;
    } catch (err) {
      throw new Error(`baseline: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.sim = new Sim(net, msg.preset, msg.seed);
    this.baseline = baseNet ? new Sim(baseNet, msg.preset, msg.seed) : null;
    this.last = msg;
    this.owed = 0;
    this.io.post({ type: 'ready', pathCount: net.count }, []);
    this.postTick();
  }

  private run(): void {
    if (!this.sim) return this.fail('run before load');
    if (this.running) return;
    this.running = true;
    if (this.isSkipping) return; // playback starts when the skip finishes (see `skipSlice`)
    this.startPlayback();
  }

  private startPlayback(): void {
    this.lastWake = this.io.now();
    this.owed = 0;
    this.timer = this.io.schedule(this.wake, WAKE_MS);
  }

  private pause(): void {
    this.running = false;
    if (this.timer !== null) this.io.cancel(this.timer);
    this.timer = null;
  }

  private readonly wake = (): void => {
    this.timer = null;
    if (!this.running || !this.sim) return;
    try {
      const now = this.io.now();
      this.owed += ((now - this.lastWake) / 1000) * this.multiplier;
      this.lastWake = now;
      let steps = Math.floor(this.owed / SIM_DT + 1e-9);
      if (steps > MAX_STEPS_PER_WAKE) {
        steps = MAX_STEPS_PER_WAKE;
        this.owed = steps * SIM_DT; // drop the backlog rather than snowball
      }
      this.owed -= steps * SIM_DT;
      for (let i = 0; i < steps; i++) this.step(true);
    } catch (err) {
      this.fail(err instanceof Error ? err.message : String(err));
      return;
    }
    if (this.running) this.timer = this.io.schedule(this.wake, WAKE_MS);
  };

  private skip(simSeconds: number): void {
    if (!this.sim) return this.fail('skip before load');
    const steps = Math.max(0, Math.round(simSeconds / SIM_DT));
    if (steps === 0 && !this.isSkipping) return this.postSkipDone();
    this.skipQueue.push(steps);
    if (this.skipQueue.length > 1) return; // already slicing; this one runs after the others
    // A playback timer must not step the sim alongside the slices; `running` stays set
    // and playback resumes once the queue drains.
    if (this.timer !== null) this.io.cancel(this.timer);
    this.timer = null;
    this.skipTimer = this.io.schedule(this.skipSlice, SKIP_YIELD_MS);
  }

  /** Runs one slice of the head skip, then yields. Same steps in the same order as one long loop. */
  private readonly skipSlice = (): void => {
    this.skipTimer = null;
    if (!this.sim || this.skipQueue.length === 0) return;
    try {
      const t0 = this.io.now();
      let n = 0;
      while (this.skipQueue[0]! > 0 && n < SKIP_SLICE_STEPS) {
        this.step(false);
        this.skipQueue[0]!--;
        n++;
        if (this.io.now() - t0 >= SKIP_SLICE_MS) break;
      }
      if (this.skipQueue[0]! > 0) {
        this.postTick(); // at most one per slice, so cars visibly move while warming up
      } else {
        this.skipQueue.shift();
        this.postSkipDone();
      }
    } catch (err) {
      this.fail(err instanceof Error ? err.message : String(err));
      return;
    }
    if (this.skipQueue.length > 0) this.skipTimer = this.io.schedule(this.skipSlice, SKIP_YIELD_MS);
    else if (this.running) this.startPlayback();
  };

  /** What the old synchronous skip posted at its end. */
  private postSkipDone(): void {
    this.postTick();
    this.postStats();
    this.postMetrics();
  }

  private cancelSkips(): void {
    if (this.skipTimer !== null) this.io.cancel(this.skipTimer);
    this.skipTimer = null;
    this.skipQueue = [];
  }

  /** One sim step, plus whatever messages fall due. */
  private step(sendTick: boolean): void {
    const sim = this.sim!;
    sim.step();
    this.baseline?.step();
    if (sendTick) this.postTick();
    if (sim.steps % STATS_EVERY === 0 && sendTick) this.postStats();
    if (sim.steps % METRICS_EVERY === 0 && sendTick) this.postMetrics();
  }

  private postTick(): void {
    const sim = this.sim!;
    const cars = sim.cars;
    const buf = new Float32Array(cars.length * TICK_STRIDE);
    cars.forEach((c, i) => {
      let flags = 0;
      if ((c.a ?? 0) < BRAKING_ACCEL) flags |= TICK_FLAG_BRAKING;
      if (c.v < STOPPED_FLAG_SPEED) flags |= TICK_FLAG_STOPPED;
      if (sim.held.has(c.id)) flags |= TICK_FLAG_YIELDING;
      flags = withVehicleCode(flags, vehicleCode(c.type ?? 'car'));
      writeTickCar(buf, i, { vehicleId: c.id, pathIndex: currentPath(c), s: c.s, speed: c.v, flags });
    });
    this.io.post({ type: 'tick', simTime: sim.time, count: cars.length, buf }, [buf.buffer]);
  }

  private postStats(): void {
    const sim = this.sim!;
    const buf = computeStats(sim.net, sim.cars, sim.takeExits(), STATS_INTERVAL_SEC);
    this.io.post({ type: 'stats', simTime: sim.time, buf }, [buf.buffer]);
  }

  private postMetrics(): void {
    const sim = this.sim!;
    const c = sim.counts();
    // completedTrips: since the last message. nodes / paths: running totals since load
    // (average control delay and vehicles served per node, max queue per path). counts: now.
    const metrics: Metrics = {
      completedTrips: sim.takeCompleted(),
      nodes: sim.metrics.nodes(),
      paths: sim.metrics.paths(),
      counts: {
        carsActive: c.carsActive,
        carsWaitingToEnter: c.carsWaitingToEnter,
        parkingFailed: c.parkingFailed,
        gridlockRemovals: c.gridlockRemovals,
      },
      scores: scoreRuns(summarize(sim), this.baseline ? summarize(this.baseline) : null),
    };
    if (this.baseline) metrics.scores!.nodes = scoreNodes(sim, this.baseline);
    this.io.post({ type: 'metrics', simTime: sim.time, metrics }, []);
  }

  private fail(message: string): void {
    this.pause();
    this.cancelSkips();
    this.io.post({ type: 'error', message }, []);
  }
}
