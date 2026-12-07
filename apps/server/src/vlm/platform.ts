// Where this host can run the local VLM (docs/summaries-design.md 8.5): macOS on Apple Silicon.
// An x64 Node under Rosetta reports x64, so it is excluded, as are Intel Macs and Linux. The flag
// only picks the default provider (local here, off elsewhere) and the picker's hint: local stays
// selectable everywhere and works when llama-server and the model pass the usual checks.
import type { VlmPlatform } from "@doggodash/shared";

export interface LocalVlmSupport {
  supported: boolean;
  /** Fixed text for the UI hint when unsupported; null when supported. */
  reason: string | null;
}

export function localVlmSupport(
  platform: string = process.platform,
  arch: string = process.arch,
): LocalVlmSupport {
  if (platform === "darwin" && arch === "arm64") return { supported: true, reason: null };
  return { supported: false, reason: "the local caption model needs macOS on Apple Silicon" };
}

/** The settings layer's view (defaultVlmSettings / withVlmProvider). */
export function vlmPlatform(support: LocalVlmSupport = localVlmSupport()): VlmPlatform {
  return { localSupported: support.supported };
}
