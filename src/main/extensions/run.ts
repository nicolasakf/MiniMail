/// <reference types="electron-vite/node" />
import createWorker from "./worker?nodeWorker";
import type { Invocation } from "./evaluate";

export function runTab(request: Invocation): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const worker = createWorker({ workerData: request });
    const timer = setTimeout(() => {
      reject(new Error("The tab took too long to respond."));
      void worker.terminate();
    }, 5000);
    worker.once("message", (reply) => {
      clearTimeout(timer);
      if ("error" in reply) reject(new Error(reply.error));
      else resolve(reply.value);
      void worker.terminate();
    });
    worker.once("error", reject);
    worker.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("The tab stopped before returning a view."));
    });
  });
}
