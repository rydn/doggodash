// The privacy notice shown before Google Gemini can write captions (docs/summaries-design.md 8.7).
// Nothing is sent to the server while it is open: accepting only marks the draft, and the next
// Save sends {provider: "gemini", geminiAcknowledge: true} (the server stamps the time and refuses
// gemini without it).
import { Button, Sheet } from "../../components/ui/index.js";
import common from "../storage/Storage.module.css";
import styles from "./Settings.module.css";

export function ProviderNotice({
  open,
  cap,
  onAccept,
  onCancel,
}: {
  open: boolean;
  /** The daily call limit the draft has now. */
  cap: number;
  onAccept: () => void;
  onCancel: () => void;
}) {
  return (
    <Sheet
      open={open}
      onClose={onCancel}
      title="Send frames to Google Gemini?"
      footer={
        <div className={styles["actions"]}>
          <Button variant="primary" onClick={onAccept}>
            I understand, use Gemini
          </Button>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      }
    >
      <ul aria-label="What Gemini gets">
        <li>
          <strong>Frames are sent to Google.</strong> For each dog event or bark, 4 to 6 still
          frames (cropped to the dog) and a fixed prompt go to Google's Gemini API. Never video,
          audio, dog names, camera names or places. The digest in prose sends placeholder text only.
        </li>
        <li>
          <strong>Free tier or paid tier matters.</strong> With a free-tier API key Google may use
          what you send to improve its products. With a paid-tier (billing enabled) key it does not.
          Use a paid-tier key if that matters to you.
        </li>
        <li>
          <strong>Held-out spans are never sent.</strong> Footage in blind review (held-out) time is
          checked again right before each call and skipped.
        </li>
        <li>
          <strong>There is a daily cap.</strong> At most {cap} calls in 24 hours (you can change it
          below). At the cap captions wait until the next day.
        </li>
      </ul>
      <p className={common["muted"]}>
        To stop, choose Off or Local and save, then remove the key. Nothing falls back to Gemini on
        its own.
      </p>
    </Sheet>
  );
}
