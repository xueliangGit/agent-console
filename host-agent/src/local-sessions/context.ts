import type { ProcessEntry } from "./types.js";

export interface ScanContext {
  homeDir: string;
  now: number;
  pidAlive: (pid: number) => boolean;
  listProcesses: () => Promise<ProcessEntry[]>;
  maxPerCli: number;
}
