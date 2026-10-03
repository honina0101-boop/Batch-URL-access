import test from "node:test";
import assert from "node:assert/strict";
import { createDeadlineTimer } from "../extension/deadline-timer.js";
import { MAX_DELAY_MS } from "../extension/model.js";

function fakeTimer() {
  let now = 0;
  let nextId = 0;
  const scheduled = new Map();
  const fired = [];
  const timer = createDeadlineTimer({
    now: () => now,
    setTimer: (callback, delay) => {
      const id = ++nextId;
      scheduled.set(id, { callback, delay });
      return id;
    },
    clearTimer: (id) => scheduled.delete(id),
    fire: (value) => fired.push(value)
  });
  return {
    timer, scheduled, fired,
    run(at) {
      now = at;
      const [id, entry] = scheduled.entries().next().value;
      scheduled.delete(id);
      entry.callback();
    }
  };
}

test("fires at the deadline and never before it, including a backwards clock change", () => {
  const t = fakeTimer();
  t.timer.schedule({ dueAt: 1000, token: 1 });
  assert.equal([...t.scheduled.values()][0].delay, 1000);
  t.run(800);
  assert.equal(t.fired.length, 0);
  assert.equal([...t.scheduled.values()][0].delay, 200);
  t.run(1000);
  assert.deepEqual(t.fired, [{ dueAt: 1000, token: 1 }]);
});

test("after sleep a deadline fires once and does not replay missed intervals", () => {
  const t = fakeTimer();
  t.timer.schedule({ dueAt: 1000, token: 1 });
  t.run(500000);
  assert.equal(t.fired.length, 1);
  assert.equal(t.scheduled.size, 0);
});

test("replacement and cancellation invalidate the previous deadline", () => {
  const t = fakeTimer();
  t.timer.schedule({ dueAt: 1000, token: 1 });
  t.timer.schedule({ dueAt: 2000, token: 2 });
  assert.equal(t.scheduled.size, 1);
  t.run(2000);
  assert.equal(t.fired[0].token, 2);
  t.timer.schedule({ dueAt: 3000, token: 3 });
  t.timer.cancel();
  assert.equal(t.scheduled.size, 0);
});

test("long deadlines are chunked instead of overflowing a native timer", () => {
  const t = fakeTimer();
  t.timer.schedule({ dueAt: MAX_DELAY_MS + 1000 });
  assert.equal([...t.scheduled.values()][0].delay, MAX_DELAY_MS);
  t.run(MAX_DELAY_MS);
  assert.equal([...t.scheduled.values()][0].delay, 1000);
  t.run(MAX_DELAY_MS + 1000);
  assert.equal(t.fired.length, 1);
  assert.throws(() => t.timer.schedule({ dueAt: NaN }), /截止时间/);
});
