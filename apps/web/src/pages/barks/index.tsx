// Barks hub (/barks) and quick bark review (/barks/review), docs/ui-design.md 5.1 and 5.2.
import { BarksHub } from "./BarksHub.js";

export { BarkQueuePage } from "./BarkQueuePage.js";

export function BarksPage() {
  return <BarksHub />;
}
