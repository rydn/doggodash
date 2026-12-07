// T1: the design-system primitives (components/ui) in jsdom, which lacks dialog.showModal on
// some versions, IntersectionObserver and matchMedia, so the fallbacks are what runs here.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Button,
  Card,
  CardHeader,
  Chip,
  clearToasts,
  EmptyState,
  FilterChips,
  Icon,
  IconButton,
  iconNames,
  MiniBars,
  RelativeTime,
  SegmentedControl,
  Sheet,
  Skeleton,
  ToastHost,
  useToast,
} from "../src/components/ui/index.js";

afterEach(() => {
  cleanup();
  clearToasts();
  vi.useRealTimers();
});

describe("Icon", () => {
  it("renders every icon decorative by default and named with a title", () => {
    // The set named in docs/ui-design.md section 1.2.
    const designed =
      "home video list paw wave more chevron-left chevron-right play pause volume volume-off fullscreen close undo skip check x filter camera person bird cat bell clock settings storage health stats tag";
    expect([...iconNames].sort()).toEqual(designed.split(" ").sort());
    for (const name of iconNames) {
      const { container, unmount } = render(<Icon name={name} />);
      const svg = container.querySelector("svg");
      expect(svg?.getAttribute("aria-hidden")).toBe("true");
      expect(svg?.childElementCount).toBeGreaterThan(0);
      unmount();
    }
    render(<Icon name="paw" title="Dogs" />);
    expect(screen.getByRole("img", { name: "Dogs" })).toBeTruthy();
  });
});

describe("Button and IconButton", () => {
  it("defaults to type=button and forwards clicks", () => {
    const onClick = vi.fn();
    render(
      <Button variant="primary" size="lg" block icon="check" onClick={onClick}>
        Save
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Save" });
    expect(button.getAttribute("type")).toBe("button");
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("names icon buttons and exposes the pressed state", () => {
    const { rerender } = render(<IconButton icon="volume-off" label="Unmute" pressed={false} />);
    const button = screen.getByRole("button", { name: "Unmute" });
    expect(button.getAttribute("aria-pressed")).toBe("false");
    rerender(<IconButton icon="volume" label="Unmute" pressed />);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    rerender(<IconButton icon="close" label="Close" />);
    expect(screen.getByRole("button", { name: "Close" }).hasAttribute("aria-pressed")).toBe(false);
  });
});

describe("Card, Chip, EmptyState, Skeleton", () => {
  it("renders a card as the requested element with a header", () => {
    render(
      <ul>
        <Card as="li" interactive aria-labelledby="h">
          <CardHeader id="h" title="Today" subtitle="Dog A" action={<a href="/x">All</a>} />
        </Card>
      </ul>,
    );
    const item = screen.getByRole("listitem", { name: "Today" });
    expect(item.tagName).toBe("LI");
    expect(screen.getByRole("heading", { level: 2, name: "Today" })).toBeTruthy();
  });

  it("renders a chip with a colour dot via the style property", () => {
    const { container } = render(<Chip color="#ff0000">Dog B</Chip>);
    const dot = container.querySelector("span[aria-hidden] ") as HTMLElement;
    expect(screen.getByText("Dog B")).toBeTruthy();
    expect(dot.style.background).toContain("rgb(255, 0, 0)");
  });

  it("renders an empty state with its action", () => {
    render(
      <EmptyState
        icon="paw"
        title="Nothing to tag"
        body="All caught up."
        action={<Button>Refresh</Button>}
      />,
    );
    expect(screen.getByText("Nothing to tag")).toBeTruthy();
    expect(screen.getByText("All caught up.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
  });

  it("hides skeletons from assistive tech", () => {
    const { container } = render(
      <>
        <Skeleton lines={3} />
        <Skeleton variant="tile" aspectRatio="4 / 3" />
        <Skeleton variant="block" height={120} />
      </>,
    );
    const skeletons = container.querySelectorAll("[data-skeleton]");
    expect(skeletons).toHaveLength(3);
    for (const s of skeletons) expect(s.getAttribute("aria-hidden")).toBe("true");
    expect((skeletons[2] as HTMLElement).style.height).toBe("120px");
  });
});

const chipOptions = [
  { value: "a", label: "Dog A" },
  { value: "b", label: "Dog B", count: 3 },
] as const;

function SingleChipsHarness() {
  const [value, setValue] = useState<"a" | "b" | null>(null);
  return <FilterChips label="Dog" options={chipOptions} value={value} onChange={setValue} />;
}

describe("FilterChips", () => {
  it("toggles a single selection and clears it on a second press", () => {
    render(<SingleChipsHarness />);
    expect(screen.getByRole("group", { name: "Dog" })).toBeTruthy();
    const a = screen.getByRole("button", { name: "Dog A" });
    fireEvent.click(a);
    expect(a.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: /Dog B/ }));
    expect(a.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: /Dog B/ }));
    expect(screen.getByRole("button", { name: /Dog B/ }).getAttribute("aria-pressed")).toBe(
      "false",
    );
  });

  it("keeps multi selections in option order", () => {
    const onChange = vi.fn();
    render(
      <FilterChips label="Dogs" multiple options={chipOptions} value={["b"]} onChange={onChange} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dog A" }));
    expect(onChange).toHaveBeenLastCalledWith(["a", "b"]);
    fireEvent.click(screen.getByRole("button", { name: /Dog B/ }));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });
});

function SegmentHarness() {
  const [value, setValue] = useState<"tracks" | "barks" | "all">("tracks");
  return (
    <SegmentedControl
      label="View"
      value={value}
      onChange={setValue}
      options={[
        { value: "tracks", label: "Tracks" },
        { value: "barks", label: "Barks" },
        { value: "all", label: "All" },
      ]}
    />
  );
}

describe("SegmentedControl", () => {
  it("is a radiogroup with roving focus and arrow key selection", () => {
    render(<SegmentHarness />);
    const group = screen.getByRole("radiogroup", { name: "View" });
    const [tracks, barks, all] = screen.getAllByRole("radio");
    expect(tracks?.getAttribute("aria-checked")).toBe("true");
    expect(tracks?.tabIndex).toBe(0);
    expect(barks?.tabIndex).toBe(-1);
    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(barks?.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(barks);
    fireEvent.keyDown(group, { key: "End" });
    expect(all?.getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(tracks?.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("radio", { name: "Barks" }));
    expect(barks?.getAttribute("aria-checked")).toBe("true");
  });
});

function SheetHarness({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <Sheet
        open={open}
        title="Event"
        onClose={() => {
          onClose?.();
          setOpen(false);
        }}
        footer={<Button>Confirm</Button>}
      >
        <p>Sheet body</p>
      </Sheet>
    </>
  );
}

describe("Sheet", () => {
  it("opens a labelled dialog and closes from the close button", () => {
    render(<SheetHarness />);
    expect(screen.queryByText("Sheet body")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    const dialog = screen.getByRole("dialog", { name: "Event" });
    expect((dialog as HTMLDialogElement).open).toBe(true);
    expect(screen.getByText("Sheet body")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes on Escape and on the scrim", () => {
    const onClose = vi.fn();
    const { container } = render(<SheetHarness onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    const dialog = screen.getByRole("dialog", { name: "Event" });
    // Native modal dialogs report Esc as "cancel"; the fallback listens for the key itself.
    if (typeof (dialog as HTMLDialogElement).showModal === "function") {
      fireEvent(dialog, new Event("cancel", { cancelable: true }));
    } else {
      fireEvent.keyDown(dialog, { key: "Escape" });
    }
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    const scrim = container.ownerDocument.querySelector("dialog > div[aria-hidden]");
    expect(scrim).not.toBeNull();
    fireEvent.click(scrim as Element);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("falls back to the open property without showModal", () => {
    const proto = HTMLDialogElement.prototype as { showModal?: unknown };
    const original = proto.showModal;
    proto.showModal = undefined;
    try {
      const onClose = vi.fn();
      render(<SheetHarness onClose={onClose} />);
      fireEvent.click(screen.getByRole("button", { name: "Open" }));
      const dialog = screen.getByRole("dialog", { name: "Event" }) as HTMLDialogElement;
      expect(dialog.open).toBe(true);
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      proto.showModal = original;
    }
  });
});

describe("MiniBars", () => {
  it("draws one bar per value with an accessible title and table", () => {
    const { container } = render(
      <MiniBars
        title="Barks per hour"
        values={[0, 2, 4]}
        labels={["00", "01", "02"]}
        highlight={2}
        color="#00ff00"
      />,
    );
    expect(screen.getByRole("img", { name: "Barks per hour" })).toBeTruthy();
    const rects = container.querySelectorAll("rect");
    expect(rects).toHaveLength(3);
    expect(Number(rects[2]?.getAttribute("height"))).toBe(100);
    expect(Number(rects[1]?.getAttribute("height"))).toBe(50);
    expect(Number(rects[0]?.getAttribute("height"))).toBe(2);
    expect(screen.getByRole("table", { name: "Barks per hour" })).toBeTruthy();
    expect(screen.getByRole("rowheader", { name: "02" })).toBeTruthy();
    expect((container.querySelector("svg") as SVGElement).style.color).toBe("rgb(0, 255, 0)");
  });

  it("survives an empty or all-zero series", () => {
    const { container } = render(<MiniBars title="None" values={[]} />);
    expect(container.querySelectorAll("rect")).toHaveLength(0);
  });
});

describe("RelativeTime", () => {
  it("renders a <time> with a machine-readable dateTime and re-renders on the tick", () => {
    vi.useFakeTimers();
    const start = new Date(2026, 11, 7, 15, 30).getTime();
    vi.setSystemTime(start);
    const { container } = render(<RelativeTime at={start - 2 * 60_000} intervalMs={60_000} />);
    const time = container.querySelector("time") as HTMLTimeElement;
    expect(time.textContent).toBe("2 min ago");
    expect(time.dateTime).toBe(new Date(start - 2 * 60_000).toISOString());
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(time.textContent).toBe("3 min ago");
  });

  it("accepts ISO strings and reports unknown input", () => {
    const iso = new Date(Date.now() - 5_000).toISOString();
    const { container, rerender } = render(<RelativeTime at={iso} />);
    expect(container.querySelector("time")?.textContent).toBe("now");
    rerender(<RelativeTime at="not a date" />);
    expect(container.querySelector("time")?.textContent).toBe("unknown");
  });
});

function ToastTrigger({ onUndo }: { onUndo: () => void }) {
  const toast = useToast();
  return (
    <button
      type="button"
      onClick={() =>
        toast.show({ message: "Labelled Dog A", action: { label: "Undo", onAction: onUndo } })
      }
    >
      Label
    </button>
  );
}

function ManyToasts() {
  const toast = useToast();
  return (
    <button
      type="button"
      onClick={() => {
        for (const n of [1, 2, 3, 4]) toast.show({ message: `Toast ${n}`, durationMs: 0 });
      }}
    >
      Many
    </button>
  );
}

describe("Toast", () => {
  it("shows an undo toast in a status region, runs the action and auto-dismisses", () => {
    vi.useFakeTimers();
    const onUndo = vi.fn();
    render(
      <>
        <ToastHost />
        <ToastTrigger onUndo={onUndo} />
      </>,
    );
    const status = screen.getByRole("status");
    fireEvent.click(screen.getByRole("button", { name: "Label" }));
    expect(status.textContent).toContain("Labelled Dog A");
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(onUndo).toHaveBeenCalledOnce();
    expect(status.textContent).not.toContain("Labelled Dog A");

    fireEvent.click(screen.getByRole("button", { name: "Label" }));
    expect(status.textContent).toContain("Labelled Dog A");
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(status.textContent).toBe("");
  });

  it("keeps at most three toasts and dismisses on demand", () => {
    render(
      <>
        <ToastHost />
        <ManyToasts />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Many" }));
    expect(screen.queryByText("Toast 1")).toBeNull();
    expect(screen.getByText("Toast 4")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Dismiss" })).toHaveLength(3);
    fireEvent.click(screen.getAllByRole("button", { name: "Dismiss" })[0] as HTMLElement);
    expect(screen.queryByText("Toast 2")).toBeNull();
  });
});
