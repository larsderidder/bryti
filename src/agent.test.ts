import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  promptWithFallback,
  refreshSystemPrompt,
} from "./agent.js";
import { buildToolSection } from "./system-prompt.js";
import { resolveModel } from "./model-infra.js";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { Config } from "./config.js";

// Minimal config for tests
function makeConfig(model: string, fallbacks: string[] = []): Config {
  return {
    agent: {
      name: "TestBot",
      system_prompt: "test",
      model,
      fallback_models: fallbacks,
    },
    telegram: { token: "", allowed_users: [] },
    whatsapp: { enabled: false, allowed_users: [] },
    threema: { enabled: false, gateway_id: "", secret: "", private_key_path: "", allowed_senders: [], api_base_url: "https://msgapi.threema.ch", callback: { host: "127.0.0.1", port: 8787, path: "/threema/callback" } },
    models: { providers: [] },
    tools: {
      web_search: { enabled: false, searxng_url: "" },
      fetch_url: { enabled: false, timeout_ms: 5000, backend: "readability", require_https: true },
    },
    cron: [],
    data_dir: "/tmp",
  } as Config;
}

function makeModel(id: string) {
  return { id, provider: "test", api: "openai-completions" };
}

function makeRegistry(models: Record<string, ReturnType<typeof makeModel>>): ModelRegistry {
  return {
    find: vi.fn((provider: string, modelId: string) => {
      const key = `${provider}/${modelId}`;
      return models[key] ?? null;
    }),
    getAvailable: vi.fn(() => Object.values(models)),
    refresh: vi.fn(),
  } as unknown as ModelRegistry;
}

function makeSession(overrides: {
  promptFn?: () => Promise<void>;
  messages?: unknown[];
  setModelFn?: () => Promise<void>;
  modelId?: string;
} = {}): AgentSession {
  const messages = overrides.messages ?? [
    {
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      stopReason: "end_turn",
    },
  ];

  return {
    model: makeModel(overrides.modelId ?? "primary"),
    prompt: overrides.promptFn ?? vi.fn().mockResolvedValue(undefined),
    setModel: overrides.setModelFn ?? vi.fn().mockResolvedValue(undefined),
    get messages() { return messages; },
  } as unknown as AgentSession;
}

describe("resolveModel", () => {
  it("finds model by provider/id string", () => {
    const registry = makeRegistry({ "test/my-model": makeModel("my-model") });
    const result = resolveModel("test/my-model", registry);
    expect(result).not.toBeNull();
    expect(result?.id).toBe("my-model");
  });

  it("returns null when model not found", () => {
    const registry = makeRegistry({});
    expect(resolveModel("test/missing", registry)).toBeNull();
  });
});

describe("buildToolSection", () => {
  it("renders sorted tools and marks extension tools", () => {
    const section = buildToolSection(
      [
        { name: "z_tool", description: "Z desc" },
        { name: "a_tool", description: "A desc" },
      ],
      new Set(["a_tool"]),
    );

    expect(section).toContain("## Your currently loaded tools");
    expect(section).toContain("- a_tool: A desc (extension)");
    expect(section).toContain("- z_tool: Z desc");
    expect(section.indexOf("a_tool")).toBeLessThan(section.indexOf("z_tool"));
  });

  it("renders placeholder when no tools are loaded", () => {
    expect(buildToolSection([], new Set())).toContain("- None");
  });
});

describe("promptWithFallback", () => {
  it("succeeds with primary model on first try", async () => {
    const session = makeSession();
    const config = makeConfig("test/primary");
    const registry = makeRegistry({ "test/primary": makeModel("primary") });

    const result = await promptWithFallback(session, "hello", config, registry, "user1");

    expect(result.modelUsed).toBe("test/primary");
    expect(result.fallbacksUsed).toBe(0);
    expect(session.prompt).toHaveBeenCalledOnce();
    expect(session.setModel).not.toHaveBeenCalled();
  });

  it("restores the configured primary after an earlier fallback", async () => {
    const session = makeSession({ modelId: "fallback" });
    const registry = makeRegistry({ "test/primary": makeModel("primary") });
    await promptWithFallback(session, "hello", makeConfig("test/primary"), registry, "user1");
    expect(session.setModel).toHaveBeenCalledExactlyOnceWith(makeModel("primary"));
    expect(vi.mocked(session.setModel).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(session.prompt).mock.invocationCallOrder[0],
    );
  });

  it("tries the fallback when primary authentication fails during model selection", async () => {
    const authError = new Error("OAuth refresh failed");
    const session = makeSession({
      modelId: "saved",
      setModelFn: vi.fn().mockRejectedValueOnce(authError).mockResolvedValueOnce(undefined),
    });
    const registry = makeRegistry({
      "test/primary": makeModel("primary"),
      "test/fallback": makeModel("fallback"),
    });

    const result = await promptWithFallback(session, "hello", makeConfig("test/primary", ["test/fallback"]), registry, "user1");

    expect(result).toEqual({ modelUsed: "test/fallback", fallbacksUsed: 1 });
    expect(session.setModel).toHaveBeenNthCalledWith(1, makeModel("primary"));
    expect(session.setModel).toHaveBeenNthCalledWith(2, makeModel("fallback"));
    expect(session.prompt).toHaveBeenCalledExactlyOnceWith("hello", undefined);
  });

  it("reports the final authentication failure without prompting an unselected model", async () => {
    const finalError = new Error("Fallback credentials unavailable");
    const session = makeSession({
      modelId: "saved",
      setModelFn: vi.fn().mockRejectedValueOnce(new Error("Primary credentials unavailable")).mockRejectedValueOnce(finalError),
    });
    const registry = makeRegistry({
      "test/primary": makeModel("primary"),
      "test/fallback": makeModel("fallback"),
    });

    await expect(promptWithFallback(session, "hello", makeConfig("test/primary", ["test/fallback"]), registry, "user1"))
      .rejects.toBe(finalError);
    expect(session.prompt).not.toHaveBeenCalled();
  });

  it("does not fall back after cancellation during a failed authentication check", async () => {
    let active = true;
    const session = makeSession({
      modelId: "saved",
      setModelFn: vi.fn(async () => {
        active = false;
        throw new Error("OAuth refresh failed");
      }),
    });
    const registry = makeRegistry({
      "test/primary": makeModel("primary"),
      "test/fallback": makeModel("fallback"),
    });

    await expect(promptWithFallback(session, "hello", makeConfig("test/primary", ["test/fallback"]), registry, "user1", undefined, {
      shouldContinue: () => active,
    })).rejects.toThrow("cancelled");
    expect(session.setModel).toHaveBeenCalledOnce();
    expect(session.prompt).not.toHaveBeenCalled();
  });

  it("does not change models or retry a busy session", async () => {
    const busy = new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
    const session = makeSession({ promptFn: vi.fn().mockRejectedValue(busy) });
    const config = makeConfig("test/primary", ["test/fallback"]);
    const registry = makeRegistry({
      "test/primary": makeModel("primary"),
      "test/fallback": makeModel("fallback"),
    });
    await expect(promptWithFallback(session, "hello", config, registry, "user1")).rejects.toBe(busy);
    expect(session.prompt).toHaveBeenCalledOnce();
    expect(session.setModel).not.toHaveBeenCalled();
  });

  it("does not touch an already streaming session", async () => {
    const session = makeSession({ modelId: "fallback" });
    Object.defineProperty(session, "isStreaming", { value: true });
    const registry = makeRegistry({ "test/primary": makeModel("primary") });
    await expect(promptWithFallback(session, "hello", makeConfig("test/primary"), registry, "user1"))
      .rejects.toThrow("already processing");
    expect(session.prompt).not.toHaveBeenCalled();
    expect(session.setModel).not.toHaveBeenCalled();
  });

  it("stops the fallback chain when the watchdog has timed out", async () => {
    let active = true;
    const session = makeSession({
      promptFn: vi.fn(async () => {
        active = false;
        throw new Error("aborted");
      }),
    });
    const config = makeConfig("test/primary", ["test/fallback"]);
    const registry = makeRegistry({
      "test/primary": makeModel("primary"),
      "test/fallback": makeModel("fallback"),
    });
    await expect(promptWithFallback(session, "hello", config, registry, "user1", undefined, {
      shouldContinue: () => active,
    })).rejects.toThrow("cancelled");
    expect(session.prompt).toHaveBeenCalledOnce();
    expect(session.setModel).not.toHaveBeenCalled();
  });

  it("does not prompt if the watchdog times out during model selection", async () => {
    let active = true;
    const session = makeSession({
      modelId: "fallback",
      setModelFn: vi.fn(async () => { active = false; }),
    });
    const registry = makeRegistry({ "test/primary": makeModel("primary") });
    await expect(promptWithFallback(session, "hello", makeConfig("test/primary"), registry, "user1", undefined, {
      shouldContinue: () => active,
    })).rejects.toThrow("cancelled");
    expect(session.prompt).not.toHaveBeenCalled();
  });

  it("falls back to second model when primary has stopReason=error", async () => {
    const failMessages = [
      {
        role: "assistant",
        content: [{ type: "text", text: "" }],
        stopReason: "error",
        errorMessage: "rate limit",
      },
    ];
    const okMessages = [
      {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        stopReason: "end_turn",
      },
    ];

    // First call returns error messages, second call returns ok messages
    let callCount = 0;
    const promptFn = vi.fn().mockImplementation(async () => { callCount++; });

    const session = {
      model: makeModel("primary"),
      prompt: promptFn,
      setModel: vi.fn().mockResolvedValue(undefined),
      get messages() {
        return callCount === 1 ? failMessages : okMessages;
      },
    } as unknown as AgentSession;

    const config = makeConfig("test/primary", ["test/fallback"]);
    const registry = makeRegistry({
      "test/primary": makeModel("primary"),
      "test/fallback": makeModel("fallback"),
    });

    const result = await promptWithFallback(session, "hello", config, registry, "user1");

    expect(result.fallbacksUsed).toBe(1);
    expect(result.modelUsed).toBe("test/fallback");
    expect(session.setModel).toHaveBeenCalledOnce();
    expect(promptFn).toHaveBeenCalledTimes(2);
  });

  it("falls back when prompt() throws", async () => {
    let callCount = 0;
    const promptFn = vi.fn().mockImplementation(async () => {
      callCount++;
      if (callCount === 1) throw new Error("connection refused");
    });

    const okMessages = [
      { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "end_turn" },
    ];
    const session = {
      model: makeModel("primary"),
      prompt: promptFn,
      setModel: vi.fn().mockResolvedValue(undefined),
      get messages() { return okMessages; },
    } as unknown as AgentSession;

    const config = makeConfig("test/primary", ["test/fallback"]);
    const registry = makeRegistry({
      "test/primary": makeModel("primary"),
      "test/fallback": makeModel("fallback"),
    });

    const result = await promptWithFallback(session, "hello", config, registry, "user1");
    expect(result.fallbacksUsed).toBe(1);
    expect(result.modelUsed).toBe("test/fallback");
  });

  it("throws when all models in the chain fail", async () => {
    const errorMessages = [
      { role: "assistant", stopReason: "error", errorMessage: "gone", content: [] },
    ];
    const session = {
      model: makeModel("primary"),
      prompt: vi.fn().mockResolvedValue(undefined),
      setModel: vi.fn().mockResolvedValue(undefined),
      get messages() { return errorMessages; },
    } as unknown as AgentSession;

    const config = makeConfig("test/primary", ["test/fallback"]);
    const registry = makeRegistry({
      "test/primary": makeModel("primary"),
      "test/fallback": makeModel("fallback"),
    });

    await expect(
      promptWithFallback(session, "hello", config, registry, "user1"),
    ).rejects.toThrow();
  });

  it("skips fallback model that is not in the registry", async () => {
    const errorMessages = [
      { role: "assistant", stopReason: "error", errorMessage: "gone", content: [] },
    ];
    const okMessages = [
      { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "end_turn" },
    ];

    let callCount = 0;
    const promptFn = vi.fn().mockImplementation(async () => { callCount++; });

    const session = {
      model: makeModel("primary"),
      prompt: promptFn,
      setModel: vi.fn().mockResolvedValue(undefined),
      get messages() { return callCount <= 1 ? errorMessages : okMessages; },
    } as unknown as AgentSession;

    const config = makeConfig("test/primary", ["test/missing", "test/good"]);
    const registry = makeRegistry({
      "test/primary": makeModel("primary"),
      // "test/missing" intentionally absent
      "test/good": makeModel("good"),
    });

    const result = await promptWithFallback(session, "hello", config, registry, "user1");
    expect(result.modelUsed).toBe("test/good");
    expect(result.fallbacksUsed).toBe(2); // primary + missing skipped + good
  });

  it("uses no fallbacks when list is empty and primary succeeds", async () => {
    const session = makeSession();
    const config = makeConfig("test/primary", []);
    const registry = makeRegistry({ "test/primary": makeModel("primary") });

    const result = await promptWithFallback(session, "hi", config, registry, "u");
    expect(result.fallbacksUsed).toBe(0);
  });
});

describe("refreshSystemPrompt", () => {
  it("refreshes canonical context without reloading extensions", async () => {
    const session = {
      reload: vi.fn().mockResolvedValue(undefined),
      refreshContext: vi.fn(),
    } as unknown as AgentSession;

    await refreshSystemPrompt(session);

    expect(session.refreshContext).toHaveBeenCalledOnce();
    expect(session.reload).not.toHaveBeenCalled();
  });

  it("refreshes before prompting; live memory is read by the native prompt-section hook", async () => {
    // Canonical history is refreshed before the next SDK run.
    const order: string[] = [];
    const session = {
      refreshContext: vi.fn().mockImplementation(() => { order.push("refresh"); }),
      prompt: vi.fn().mockImplementation(async () => { order.push("prompt"); }),
      get messages() {
        return [{ role: "assistant", stopReason: "end_turn", content: [] }];
      },
    } as unknown as AgentSession;

    await refreshSystemPrompt(session);
    await session.prompt("hi");

    expect(order).toEqual(["refresh", "prompt"]);
  });
});
