import { createClaudeAdapter } from "./claude.js";
import { createPtyAdapter } from "./pty.js";
import { AdapterRegistry } from "./registry.js";

export function registerDefaultAdapters(registry: AdapterRegistry): AdapterRegistry {
  registry.register(createClaudeAdapter());
  registry.register(createPtyAdapter(), { fallback: true });
  return registry;
}

export function createDefaultRegistry(): AdapterRegistry {
  return registerDefaultAdapters(new AdapterRegistry());
}
