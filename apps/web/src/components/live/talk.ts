/** Whether push-to-talk can work here, and why not. */
export type TalkAvailability = { enabled: true } | { enabled: false; reason: string };

export function talkAvailability(input: {
  talkbackConfigured: boolean;
  secureContext: boolean;
  hasMediaDevices: boolean;
}): TalkAvailability {
  if (!input.talkbackConfigured) {
    return { enabled: false, reason: "Talkback is not set up for this camera." };
  }
  if (!input.secureContext) {
    return {
      enabled: false,
      reason:
        "The browser only allows the microphone over HTTPS or on localhost. Open DoggoDash through its HTTPS address to talk.",
    };
  }
  if (!input.hasMediaDevices) {
    return { enabled: false, reason: "This browser has no microphone access." };
  }
  return { enabled: true };
}

export function currentTalkAvailability(talkbackConfigured: boolean): TalkAvailability {
  return talkAvailability({
    talkbackConfigured,
    secureContext: typeof window !== "undefined" && window.isSecureContext,
    hasMediaDevices:
      typeof navigator !== "undefined" &&
      typeof navigator.mediaDevices?.getUserMedia === "function",
  });
}

/** The talk button's message when the server refused the session with camera_busy/talk_busy. */
export function talkBusyText(serverMessage: string): string {
  return `Camera busy (${serverMessage}). Try again in a few seconds.`;
}
