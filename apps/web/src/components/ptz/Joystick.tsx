import { type PointerEvent, useRef, useState } from "react";
import styles from "./Ptz.module.css";
import { joystickVector, offsetFromCentre, type PtzDrive, type Vector } from "./ptz-drive.js";

/** Round pad: press and drag to pan/tilt, release to stop. */
export function Joystick({ drive, disabled }: { drive: PtzDrive; disabled?: boolean }) {
  const pad = useRef<HTMLDivElement>(null);
  const [knob, setKnob] = useState<Vector>({ pan: 0, tilt: 0 });

  const update = (ev: PointerEvent<HTMLDivElement>) => {
    const el = pad.current;
    if (!el) return;
    const { dx, dy, radius } = offsetFromCentre(ev.clientX, ev.clientY, el.getBoundingClientRect());
    const v = joystickVector(dx, dy, radius);
    setKnob(v);
    drive.set({ pan: v.pan, tilt: v.tilt });
  };

  const end = () => {
    setKnob({ pan: 0, tilt: 0 });
    drive.release();
  };

  return (
    <div
      ref={pad}
      className={styles["pad"]}
      role="application"
      aria-label="Pan and tilt joystick"
      aria-disabled={disabled}
      onPointerDown={(ev) => {
        if (disabled || ev.button !== 0) return;
        ev.currentTarget.setPointerCapture(ev.pointerId);
        update(ev);
      }}
      onPointerMove={(ev) => {
        if (drive.active) update(ev);
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
    >
      <div
        className={styles["knob"]}
        style={{
          transform: `translate(calc(-50% + ${knob.pan * 40}%), calc(-50% + ${-knob.tilt * 40}%))`,
        }}
      />
    </div>
  );
}

/** Zoom in/out: hold to zoom. */
export function ZoomButtons({ drive, disabled }: { drive: PtzDrive; disabled?: boolean }) {
  const hold = (zoom: number) => ({
    onPointerDown: (ev: PointerEvent<HTMLButtonElement>) => {
      if (disabled || ev.button !== 0) return;
      ev.currentTarget.setPointerCapture(ev.pointerId);
      drive.set({ pan: 0, tilt: 0, zoom });
    },
    onPointerUp: () => drive.release(),
    onPointerCancel: () => drive.release(),
    onLostPointerCapture: () => drive.release(),
  });
  return (
    <div className={styles["zoom"]}>
      <button type="button" disabled={disabled} aria-label="Zoom in" {...hold(0.5)}>
        +
      </button>
      <button type="button" disabled={disabled} aria-label="Zoom out" {...hold(-0.5)}>
        −
      </button>
    </div>
  );
}
