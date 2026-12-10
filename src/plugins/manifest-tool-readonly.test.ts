import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { loadPluginManifest } from "./manifest.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

function loadToolManifest(toolMetadata: Record<string, unknown>) {
  const dir = dirs.make("plugin-read-only-");
  fs.writeFileSync(
    path.join(dir, "openclaw.plugin.json"),
    JSON.stringify({
      id: "read-canary",
      configSchema: { type: "object" },
      contracts: { tools: ["canary_read", "canary_write", "canary_unspecified"] },
      toolMetadata,
    }),
  );
  return loadPluginManifest(dir);
}

it("rejects a read-only tool that also declares side effects at manifest load", () => {
  expect(loadToolManifest({ canary_read: { readOnly: true, sideEffecting: true } })).toMatchObject({
    ok: false,
    error: expect.stringMatching(/canary_read.*readOnly.*sideEffecting/),
  });
});

it("preserves explicit read-only metadata without inferring it from absent side effects", () => {
  const result = loadToolManifest({
    canary_read: { readOnly: true },
    canary_write: { readOnly: false, sideEffecting: true },
    canary_unspecified: { sideEffecting: false },
  });
  expect(result).toMatchObject({
    ok: true,
    manifest: {
      toolMetadata: { canary_read: { readOnly: true }, canary_write: { sideEffecting: true } },
    },
  });
  if (result.ok) {
    expect(result.manifest.toolMetadata?.canary_write?.readOnly).toBeUndefined();
    expect(result.manifest.toolMetadata?.canary_unspecified?.readOnly).toBeUndefined();
  }
});
