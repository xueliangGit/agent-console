export interface ScanContext {
  homeDir: string;
  now: number;
  pidAlive: (pid: number) => boolean;
  maxPerCli: number;
}
