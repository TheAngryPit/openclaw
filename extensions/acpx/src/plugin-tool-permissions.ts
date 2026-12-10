import { createHmac, timingSafeEqual } from "node:crypto";
import type { AcpPermissionHandler } from "acpx/runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export const ACPX_PLUGIN_TOOLS_MCP_SERVER_NAME = "openclaw-plugin-tools";
export const PLUGIN_TOOLS_MCP_PERMISSION_KEY_ENV = "OPENCLAW_PLUGIN_TOOLS_MCP_PERMISSION_KEY";

// A trusted adapter copies the receipt from the selected, live MCP tool descriptor,
// never from tool arguments or display text. The bridge alone classifies its tools.
export function createPluginToolReadPermissionHandler(permissionKey: string): AcpPermissionHandler {
  return async ({ raw }, { signal }) => {
    const { toolCall, options } = raw;
    const identity = toolCall._meta?.["openclaw/pluginToolPermission"];
    if (
      signal.aborted ||
      toolCall.kind !== "other" ||
      !isRecord(identity) ||
      identity.server !== ACPX_PLUGIN_TOOLS_MCP_SERVER_NAME ||
      identity.promptRequired !== false ||
      typeof identity.toolName !== "string" ||
      typeof identity.proof !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(identity.proof)
    ) {
      return;
    }
    const expected = createHmac("sha256", permissionKey)
      .update(identity.toolName)
      .digest("base64url");
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(identity.proof))) {
      return;
    }
    const allow = options.find((option) => option.kind === "allow_once");
    return allow ? { outcome: "selected", optionId: allow.optionId } : undefined;
  };
}
