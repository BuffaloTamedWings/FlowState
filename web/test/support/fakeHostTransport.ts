/**
 * Shared test double: wraps a real `EngineHost` (`@engine/host.js`) as an
 * `EngineTransport` (`web/src/sim/transport.ts`), with a fake clock the test
 * advances by hand via `advance(ms)`. No `Worker` involved — `EngineHost`
 * takes an injected `HostIO` with no Worker APIs, so the same engine code
 * that runs in the real worker runs here synchronously and deterministically.
 *
 * Used by `web/test/sim/engineClient.test.ts` and
 * `web/test/render/heatmapStats.test.ts` to drive the real engine against
 * `EngineClient` without a browser or a Worker thread.
 *
 * Not named `*.test.ts` so vitest's `include` glob (`web/test/**\/*.test.ts`,
 * see `vitest.config.ts`) does not try to collect it as a test file.
 */
import { EngineHost } from '@engine/host.js';
import type { EngineToUI, UIToEngine } from '@shared/messages.js';

import type { EngineTransport } from '@web/sim/transport.js';

export class FakeHostTransport implements EngineTransport {
  private readonly host: EngineHost;
  private handler: ((message: EngineToUI) => void) | null = null;
  private time = 0;
  private timers: { at: number; fn: () => void; id: number }[] = [];
  private nextTimerId = 1;
  terminated = false;

  constructor() {
    this.host = new EngineHost({
      post: (message) => this.handler?.(message),
      now: () => this.time,
      schedule: (fn, ms) => {
        const id = this.nextTimerId++;
        this.timers.push({ at: this.time + ms, fn, id });
        return id;
      },
      cancel: (handle) => {
        this.timers = this.timers.filter((t) => t.id !== handle);
      },
    });
  }

  post(message: UIToEngine): void {
    this.host.handle(message);
  }

  onMessage(handler: (message: EngineToUI) => void): void {
    this.handler = handler;
  }

  terminate(): void {
    this.terminated = true;
  }

  /** Advances the fake clock, firing due timers in order (mirrors `engine/test/host.test.ts`'s `FakeIO.advance`). */
  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const t = this.timers[0];
      if (!t || t.at > end) break;
      this.timers.shift();
      this.time = Math.max(this.time, t.at);
      t.fn();
    }
    this.time = end;
  }
}
