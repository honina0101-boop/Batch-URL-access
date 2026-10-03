import { createDeadlineTimer } from "./deadline-timer.js";

const timer = createDeadlineTimer({
  fire: (value) => self.postMessage({ type: "DUE", timer: value })
});

self.onmessage = ({ data }) => {
  if (data.type === "SCHEDULE") timer.schedule(data.timer);
  if (data.type === "CANCEL") timer.cancel();
};
