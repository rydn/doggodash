// Where this host can run the local VLM (docs/summaries-design.md 8.5): macOS on Apple Silicon
// (llama.cpp's Metal build) and Linux x64 (its Vulkan build, on the GPU when the Vulkan driver
// has one, else on the CPU). An x64 Node under Rosetta reports darwin x64, so it is excluded, as
// are Intel Macs and other Linux CPUs: no llama.cpp build is pinned for them (tools/fetch-vlm).
// The flag only picks the default provider (local here, off elsewhere) and the picker's hint:
// local stays selectable everywhere and works when llama-server and the model pass the usual
// checks.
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
  if (platform === "linux" && arch === "x64") return { supported: true, reason: null };
  return {
    supported: false,
    reason: "the local caption model needs macOS on Apple Silicon or Linux on x64",
  };
}

/** The settings layer's view (defaultVlmSettings / withVlmProvider). */
export function vlmPlatform(support: LocalVlmSupport = localVlmSupport()): VlmPlatform {
  return { localSupported: support.supported };
}
