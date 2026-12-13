import { parentPort, workerData } from "node:worker_threads";
import { evaluate } from "./evaluate";

void evaluate(workerData).then(
  (value) => parentPort!.postMessage({ value }),
  (error) => parentPort!.postMessage({ error: error instanceof Error ? error.message : typeof error === "string" ? error : JSON.stringify(error) }),
);
