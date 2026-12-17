import { createAgyAdapter } from "./agy.js";
import { createCbcAdapter } from "./cbc.js";
import { createClaudeAdapter } from "./claude.js";
import { createCodexAdapter } from "./codex.js";
import { createDshAdapter } from "./dsh.js";
import { createGeminiAdapter } from "./gemini.js";
import { createOpencodeAdapter } from "./opencode.js";
import { createPtyAdapter } from "./pty.js";
import { createQodercliAdapter } from "./qodercli.js";
import { AdapterRegistry } from "./registry.js";

export function registerDefaultAdapters(registry: AdapterRegistry): AdapterRegistry {
  registry.register(createClaudeAdapter());
  registry.register(createCbcAdapter());
  registry.register(createQodercliAdapter());
  registry.register(createAgyAdapter());
  registry.register(createDshAdapter());
  registry.register(createOpencodeAdapter());
  registry.register(createCodexAdapter());
  registry.register(createGeminiAdapter());
  registry.register(createPtyAdapter(), { fallback: true });
  return registry;
}

export function createDefaultRegistry(): AdapterRegistry {
  return registerDefaultAdapters(new AdapterRegistry());
}
