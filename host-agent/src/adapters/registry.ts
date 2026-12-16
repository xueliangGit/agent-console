import type { AgentAdapter } from "./types.js";

export class AdapterRegistry {
  private adapters: AgentAdapter[] = [];
  private fallbackIds = new Set<string>();

  register(adapter: AgentAdapter, opts?: { fallback?: boolean }): void {
    if (this.adapters.some((a) => a.id === adapter.id)) {
      throw new Error(`adapter already registered: ${adapter.id}`);
    }
    if (opts?.fallback) this.fallbackIds.add(adapter.id);
    this.adapters.push(adapter);
    this.reorder();
  }

  private reorder(): void {
    const specific = this.adapters.filter((a) => !this.fallbackIds.has(a.id));
    const fallback = this.adapters.filter((a) => this.fallbackIds.has(a.id));
    this.adapters = [...specific, ...fallback];
  }

  get(id: string): AgentAdapter | undefined {
    return this.adapters.find((a) => a.id === id);
  }

  list(): AgentAdapter[] {
    return [...this.adapters];
  }

  isFallback(id: string): boolean {
    return this.fallbackIds.has(id);
  }
}
