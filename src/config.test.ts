import { describe, expect, test } from "bun:test";
import { loadConfig } from "./config";

describe("WS_IDLE_TIMEOUT_SECONDS", () => {
  test("defaults to 120 seconds when unset", () => {
    expect(loadConfig({}).wsIdleTimeoutSeconds).toBe(120);
  });

  test.each([1, 960])("accepts %i seconds", (seconds) => {
    expect(loadConfig({ WS_IDLE_TIMEOUT_SECONDS: String(seconds) }).wsIdleTimeoutSeconds).toBe(seconds);
  });

  test("rejects values below the minimum", () => {
    expect(() => loadConfig({ WS_IDLE_TIMEOUT_SECONDS: "0" })).toThrow(
      "WS_IDLE_TIMEOUT_SECONDS must be a positive integer",
    );
  });

  test("rejects values above Bun's maximum", () => {
    expect(() => loadConfig({ WS_IDLE_TIMEOUT_SECONDS: "961" })).toThrow(
      "WS_IDLE_TIMEOUT_SECONDS must not exceed 960 seconds",
    );
  });
});
