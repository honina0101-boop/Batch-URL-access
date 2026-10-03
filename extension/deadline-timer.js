import { MAX_DELAY_MS } from "./model.js";

// One deadline at a time. Late wake-ups emit one notification, never a burst.
export function createDeadlineTimer({
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  fire
}) {
  let handle = null;
  let current = null;

  function cancel() {
    if (handle !== null) clearTimer(handle);
    handle = null;
    current = null;
  }

  function arm() {
    const remaining = current.dueAt - now();
    handle = setTimer(() => {
      handle = null;
      if (!current) return;
      if (current.dueAt > now()) {
        arm();
        return;
      }
      const completed = current;
      current = null;
      fire(completed);
    }, Math.max(0, Math.min(MAX_DELAY_MS, remaining)));
  }

  return {
    schedule(timer) {
      cancel();
      if (!timer || !Number.isFinite(timer.dueAt)) {
        throw new Error("计时截止时间无效。");
      }
      current = { ...timer };
      arm();
    },
    cancel
  };
}
