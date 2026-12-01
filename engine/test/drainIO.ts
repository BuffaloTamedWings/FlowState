import type { EngineToUI } from '@shared/messages.js';
import type { HostIO } from '../src/host.js';

/**
 * A `HostIO` whose timers don't fire on their own: `drain()` runs every scheduled
 * callback (in order, including ones they schedule) until none are left. For tests
 * that call `skip` and just want the finished result, now that `skip` runs in slices.
 * Don't `drain()` while a playback loop is running -- it reschedules forever.
 */
export function drainIO(post: (m: EngineToUI) => void): { io: HostIO; drain: () => void } {
  let queue: { fn: () => void; id: number }[] = [];
  let next = 1;
  const io: HostIO = {
    post: (m) => post(m),
    now: () => 0,
    schedule: (fn) => { const id = next++; queue.push({ fn, id }); return id; },
    cancel: (h) => { queue = queue.filter((t) => t.id !== h); },
  };
  const drain = (): void => {
    while (queue.length > 0) queue.shift()!.fn();
  };
  return { io, drain };
}
