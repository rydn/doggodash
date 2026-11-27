// Pure helpers for the ONVIF GetSystemDateAndTime check (0.6 offline test). This call is allowed
// unauthenticated by the ONVIF core spec, so the check needs no credentials at all.

export const GET_SYSTEM_DATE_AND_TIME_BODY = `<?xml version="1.0" encoding="UTF-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"><s:Body xmlns:tds="http://www.onvif.org/ver10/device/wsdl"><tds:GetSystemDateAndTime/></s:Body></s:Envelope>`;

export interface CameraClock {
  utc: Date;
  /** "NTP" or "Manual" as reported by the camera, if present. */
  dateTimeType: string | null;
  timezone: string | null;
}

function tag(xml: string, name: string): string | null {
  // Matches <ns:Name>value</ns:Name> or <Name>value</Name>, the first occurrence.
  const re = new RegExp(
    `<(?:[A-Za-z0-9_]+:)?${name}>\\s*([^<]*?)\\s*</(?:[A-Za-z0-9_]+:)?${name}>`,
  );
  return re.exec(xml)?.[1] ?? null;
}

function block(xml: string, name: string): string | null {
  const re = new RegExp(`<(?:[A-Za-z0-9_]+:)?${name}>([\\s\\S]*?)</(?:[A-Za-z0-9_]+:)?${name}>`);
  return re.exec(xml)?.[1] ?? null;
}

/** Parse a GetSystemDateAndTimeResponse. Throws if there is no UTCDateTime. */
export function parseSystemDateAndTime(xml: string): CameraClock {
  const utcBlock = block(xml, "UTCDateTime");
  if (utcBlock === null) throw new Error("response has no UTCDateTime");
  const field = (scope: string | null, name: string) => {
    const v = scope === null ? null : tag(scope, name);
    const n = v === null ? Number.NaN : Number(v);
    if (!Number.isInteger(n)) throw new Error(`UTCDateTime has no valid ${name}`);
    return n;
  };
  const date = block(utcBlock, "Date");
  const time = block(utcBlock, "Time");
  const utc = new Date(
    Date.UTC(
      field(date, "Year"),
      field(date, "Month") - 1,
      field(date, "Day"),
      field(time, "Hour"),
      field(time, "Minute"),
      field(time, "Second"),
    ),
  );
  const tz = block(xml, "TimeZone");
  return {
    utc,
    dateTimeType: tag(xml, "DateTimeType"),
    timezone: tz === null ? null : tag(tz, "TZ"),
  };
}

/**
 * Camera clock minus host clock in seconds, compensating for request latency by comparing with
 * the midpoint of the request. The camera reports whole seconds, so +/-1 s is noise.
 */
export function clockDriftSeconds(camera: Date, sentAt: number, receivedAt: number): number {
  const midpoint = (sentAt + receivedAt) / 2;
  return Math.round((camera.getTime() - midpoint) / 100) / 10;
}
