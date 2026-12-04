// Minimal ONVIF device (SOAP 1.2 over HTTP) for one fake camera. It answers what onvif 1.1.1's
// connect() asks for (GetSystemDateAndTime, GetServices or GetCapabilities, GetProfiles,
// GetVideoSources), plus GetDeviceInformation, GetStreamUri and the PTZ calls DoggoDash uses:
// GetStatus, ContinuousMove, Stop, GotoPreset, SetPreset, RemovePreset, GetPresets.
// Tapo C530WS quirks it copies (spikes/camera-probe/fixtures/*.onvif.json):
// - PTZ MoveStatus is always UNKNOWN; only the position tells whether the head moves,
// - no zoom axis,
// - the device clock is days off, so the library's timeShift is meaningless,
// - event PullPoint subscriptions fail with "socket hang up".
// Any WS-Security header (or none) is accepted.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { FakeCameraSpec } from "./cameras.js";
import type { PtzSimulator } from "./ptz-sim.js";

export const NS = {
  soap: "http://www.w3.org/2003/05/soap-envelope",
  tt: "http://www.onvif.org/ver10/schema",
  device: "http://www.onvif.org/ver10/device/wsdl",
  media: "http://www.onvif.org/ver10/media/wsdl",
  ptz: "http://www.onvif.org/ver20/ptz/wsdl",
  events: "http://www.onvif.org/ver10/events/wsdl",
} as const;

const SERVICE_PATHS: Record<keyof Omit<typeof NS, "soap" | "tt">, string> = {
  device: "/onvif/device_service",
  media: "/onvif/media_service",
  ptz: "/onvif/ptz_service",
  events: "/onvif/event_service",
};

const POSITION_SPACE = "http://www.onvif.org/ver10/tptz/PanTiltSpaces/PositionGenericSpace";
const VELOCITY_SPACE = "http://www.onvif.org/ver10/tptz/PanTiltSpaces/VelocityGenericSpace";
const PTZ_CONFIG_TOKEN = "PTZTOKEN";
const MAX_BODY = 256 * 1024;

/** Default device clock offset: the measured cameras were about six days off. */
export const DEFAULT_CLOCK_SKEW_S = 6 * 24 * 3600;

export interface OnvifServerOptions {
  camera: FakeCameraSpec;
  /** RTSP port the stream URIs point at (the fake's proxy). */
  rtspPort: number;
  ptz: PtzSimulator;
  host?: string;
  /** Defaults to camera.onvifPort; 0 picks a free port. */
  port?: number;
  /** While true, every request has its socket closed (the camera is off the network). */
  isOffline?: () => boolean;
  /** Seconds added to the reported device clock. */
  clockSkewS?: number;
  now?: () => number;
  log?: (line: string) => void;
}

export interface OnvifServer {
  port: number;
  /** Operations served so far, in order (for tests); at most the last 500. */
  calls: string[];
  close(): Promise<void>;
}

export function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

export interface SoapOperation {
  name: string;
  namespace: string | undefined;
  /** Inner XML of the operation element. */
  body: string;
}

/** Finds the operation element in a SOAP request: its local name, namespace and content. */
export function parseOperation(xml: string): SoapOperation | undefined {
  const bodyMatch = /<(?:[\w-]+:)?Body\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?Body>/.exec(xml);
  if (!bodyMatch) return undefined;
  const inner = bodyMatch[1] ?? "";
  const op = /<(?:([\w-]+):)?([\w-]+)((?:\s[^>]*?)?)(\/?)>/.exec(inner);
  if (!op) return undefined;
  const [, prefix, name = "", attrs = "", selfClosing] = op;
  let namespace = /\sxmlns="([^"]+)"/.exec(attrs)?.[1];
  if (prefix) {
    const re = new RegExp(`xmlns:${prefix}="([^"]+)"`);
    namespace = re.exec(attrs)?.[1] ?? re.exec(xml)?.[1];
  }
  let body = "";
  if (!selfClosing) {
    const close = new RegExp(`</(?:[\\w-]+:)?${name}>`);
    const start = op.index + op[0].length;
    const end = inner.slice(start).search(close);
    body = end < 0 ? inner.slice(start) : inner.slice(start, start + end);
  }
  return { name, namespace, body };
}

/** Text content of the first element with this local name. */
export function textOf(xml: string, element: string): string | undefined {
  const m = new RegExp(`<(?:[\\w-]+:)?${element}\\b[^>]*>([^<]*)</(?:[\\w-]+:)?${element}>`).exec(
    xml,
  );
  return m?.[1] === undefined ? undefined : xmlUnescape(m[1].trim());
}

/** Content of the first element with this local name (may contain markup). */
function innerOf(xml: string, element: string): string | undefined {
  const m = new RegExp(
    `<(?:[\\w-]+:)?${element}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${element}>`,
  ).exec(xml);
  return m?.[1];
}

/** Attribute of the first element with this local name. */
export function attrOf(xml: string, element: string, attr: string): string | undefined {
  const tag = new RegExp(`<(?:[\\w-]+:)?${element}\\b([^>]*)>`).exec(xml)?.[1];
  if (tag === undefined) return undefined;
  const m = new RegExp(`(?:^|\\s)${attr}="([^"]*)"`).exec(tag);
  return m?.[1] === undefined ? undefined : xmlUnescape(m[1]);
}

/** ISO 8601 duration such as PT0.3S or PT1M5S, in ms; undefined when absent or invalid. */
export function parseDurationMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const m = /^P(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value);
  if (!m || value === "P" || value === "PT") return undefined;
  const [h, min, s] = [m[1], m[2], m[3]].map((v) => (v === undefined ? 0 : Number(v)));
  return ((h ?? 0) * 3600 + (min ?? 0) * 60 + (s ?? 0)) * 1000;
}

function envelope(body: string): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<s:Envelope xmlns:s="${NS.soap}" xmlns:tt="${NS.tt}" xmlns:tds="${NS.device}"` +
    ` xmlns:trt="${NS.media}" xmlns:tptz="${NS.ptz}" xmlns:tev="${NS.events}"` +
    ` xmlns:ter="http://www.onvif.org/ver10/error"` +
    ` xmlns:wsnt="http://docs.oasis-open.org/wsn/b-2" xmlns:wstop="http://docs.oasis-open.org/wsn/t-1"` +
    ` xmlns:tns1="http://www.onvif.org/ver10/topics" xmlns:xs="http://www.w3.org/2001/XMLSchema">` +
    `<s:Body>${body}</s:Body></s:Envelope>`
  );
}

class SoapFault extends Error {
  readonly code: "Sender" | "Receiver";
  readonly subcodes: string[];
  constructor(code: "Sender" | "Receiver", subcodes: string[], reason: string) {
    super(reason);
    this.code = code;
    this.subcodes = subcodes;
  }
}

function faultXml(f: SoapFault): string {
  let sub = "";
  for (const s of [...f.subcodes].reverse()) {
    sub = `<s:Subcode><s:Value>${s}</s:Value>${sub}</s:Subcode>`;
  }
  return envelope(
    `<s:Fault><s:Code><s:Value>s:${f.code}</s:Value>${sub}</s:Code>` +
      `<s:Reason><s:Text xml:lang="en">${xmlEscape(f.message)}</s:Text></s:Reason></s:Fault>`,
  );
}

const notSupported = (op: string) =>
  new SoapFault(
    "Receiver",
    ["ter:ActionNotSupported"],
    `${op} is not supported by the fake camera`,
  );

function dateTimeXml(d: Date): string {
  return (
    `<tt:Time><tt:Hour>${d.getUTCHours()}</tt:Hour><tt:Minute>${d.getUTCMinutes()}</tt:Minute>` +
    `<tt:Second>${d.getUTCSeconds()}</tt:Second></tt:Time>` +
    `<tt:Date><tt:Year>${d.getUTCFullYear()}</tt:Year><tt:Month>${d.getUTCMonth() + 1}</tt:Month>` +
    `<tt:Day>${d.getUTCDate()}</tt:Day></tt:Date>`
  );
}

/** Builds the SOAP handlers for one camera; `base` is http://host:port of the request. */
function createHandlers(opts: OnvifServerOptions) {
  const cam = opts.camera;
  const now = opts.now ?? Date.now;
  const skewMs = (opts.clockSkewS ?? DEFAULT_CLOCK_SKEW_S) * 1000;
  const deviceTime = () => new Date(Math.floor((now() + skewMs) / 1000) * 1000);
  const profiles = [
    { token: "profile_1", name: "mainStream", stream: cam.main, bitrate: 3584 },
    { token: "profile_2", name: "minorStream", stream: cam.sub, bitrate: 256 },
  ];

  const requireProfile = (body: string) => {
    const token = textOf(body, "ProfileToken");
    const p = profiles.find((x) => x.token === token);
    if (!p)
      throw new SoapFault("Sender", ["ter:InvalidArgVal", "ter:NoProfile"], "No such profile");
    return p;
  };
  const requirePreset = (body: string) => {
    const token = textOf(body, "PresetToken");
    if (!token || !opts.ptz.presets().some((p) => p.token === token)) {
      throw new SoapFault("Sender", ["ter:InvalidArgVal", "ter:NoToken"], "No such preset");
    }
    return token;
  };

  const profileXml = (p: (typeof profiles)[number]) =>
    `<trt:Profiles token="${p.token}" fixed="true"><tt:Name>${p.name}</tt:Name>` +
    `<tt:VideoSourceConfiguration token="vsconf"><tt:Name>VideoSourceConfig</tt:Name>` +
    `<tt:UseCount>2</tt:UseCount><tt:SourceToken>vsrc</tt:SourceToken>` +
    `<tt:Bounds x="0" y="0" width="${cam.main.width}" height="${cam.main.height}"/>` +
    `</tt:VideoSourceConfiguration>` +
    `<tt:AudioSourceConfiguration token="asconf"><tt:Name>AudioSourceConfig</tt:Name>` +
    `<tt:UseCount>2</tt:UseCount><tt:SourceToken>asrc</tt:SourceToken></tt:AudioSourceConfiguration>` +
    `<tt:VideoEncoderConfiguration token="${p.stream.kind}"><tt:Name>VideoEncoder_${p.token.slice(-1)}</tt:Name>` +
    `<tt:UseCount>1</tt:UseCount><tt:Encoding>H264</tt:Encoding>` +
    `<tt:Resolution><tt:Width>${p.stream.width}</tt:Width><tt:Height>${p.stream.height}</tt:Height></tt:Resolution>` +
    `<tt:Quality>3</tt:Quality><tt:RateControl><tt:FrameRateLimit>25</tt:FrameRateLimit>` +
    `<tt:EncodingInterval>1</tt:EncodingInterval><tt:BitrateLimit>${p.bitrate}</tt:BitrateLimit></tt:RateControl>` +
    `<tt:H264><tt:GovLength>25</tt:GovLength><tt:H264Profile>Main</tt:H264Profile></tt:H264>` +
    `<tt:SessionTimeout>PT0H1M5S</tt:SessionTimeout></tt:VideoEncoderConfiguration>` +
    `<tt:AudioEncoderConfiguration token="microphone"><tt:Name>AudioEncoder_1</tt:Name>` +
    `<tt:UseCount>2</tt:UseCount><tt:Encoding>G711</tt:Encoding><tt:Bitrate>65536</tt:Bitrate>` +
    `<tt:SampleRate>8000</tt:SampleRate><tt:SessionTimeout>PT0H1M5S</tt:SessionTimeout>` +
    `</tt:AudioEncoderConfiguration>` +
    `<tt:PTZConfiguration token="${PTZ_CONFIG_TOKEN}"><tt:Name>PTZ</tt:Name><tt:UseCount>2</tt:UseCount>` +
    `<tt:NodeToken>PTZNODETOKEN</tt:NodeToken>` +
    `<tt:DefaultContinuousPanTiltVelocitySpace>${VELOCITY_SPACE}</tt:DefaultContinuousPanTiltVelocitySpace>` +
    `<tt:DefaultPTZTimeout>PT10S</tt:DefaultPTZTimeout>` +
    `<tt:PanTiltLimits><tt:Range><tt:URI>${POSITION_SPACE}</tt:URI>` +
    `<tt:XRange><tt:Min>-1</tt:Min><tt:Max>1</tt:Max></tt:XRange>` +
    `<tt:YRange><tt:Min>-1</tt:Min><tt:Max>1</tt:Max></tt:YRange></tt:Range></tt:PanTiltLimits>` +
    `</tt:PTZConfiguration></trt:Profiles>`;

  const device: Record<string, (body: string, base: string) => string> = {
    GetSystemDateAndTime: () =>
      `<tds:GetSystemDateAndTimeResponse><tds:SystemDateAndTime>` +
      `<tt:DateTimeType>NTP</tt:DateTimeType><tt:DaylightSavings>false</tt:DaylightSavings>` +
      `<tt:TimeZone><tt:TZ>UTC0</tt:TZ></tt:TimeZone>` +
      `<tt:UTCDateTime>${dateTimeXml(deviceTime())}</tt:UTCDateTime>` +
      `<tt:LocalDateTime>${dateTimeXml(deviceTime())}</tt:LocalDateTime>` +
      `</tds:SystemDateAndTime></tds:GetSystemDateAndTimeResponse>`,
    GetServices: (_body, base) =>
      `<tds:GetServicesResponse>${Object.entries(SERVICE_PATHS)
        .map(
          ([key, path]) =>
            `<tds:Service><tds:Namespace>${NS[key as keyof typeof SERVICE_PATHS]}</tds:Namespace>` +
            `<tds:XAddr>${base}${path}</tds:XAddr>` +
            `<tds:Version><tt:Major>2</tt:Major><tt:Minor>20</tt:Minor></tds:Version></tds:Service>`,
        )
        .join("")}</tds:GetServicesResponse>`,
    GetCapabilities: (_body, base) =>
      `<tds:GetCapabilitiesResponse><tds:Capabilities>` +
      `<tt:Device><tt:XAddr>${base}${SERVICE_PATHS.device}</tt:XAddr></tt:Device>` +
      `<tt:Events><tt:XAddr>${base}${SERVICE_PATHS.events}</tt:XAddr>` +
      `<tt:WSSubscriptionPolicySupport>false</tt:WSSubscriptionPolicySupport>` +
      `<tt:WSPullPointSupport>true</tt:WSPullPointSupport>` +
      `<tt:WSPausableSubscriptionManagerInterfaceSupport>false</tt:WSPausableSubscriptionManagerInterfaceSupport>` +
      `</tt:Events>` +
      `<tt:Media><tt:XAddr>${base}${SERVICE_PATHS.media}</tt:XAddr><tt:StreamingCapabilities>` +
      `<tt:RTPMulticast>false</tt:RTPMulticast><tt:RTP_TCP>true</tt:RTP_TCP>` +
      `<tt:RTP_RTSP_TCP>true</tt:RTP_RTSP_TCP></tt:StreamingCapabilities></tt:Media>` +
      `<tt:PTZ><tt:XAddr>${base}${SERVICE_PATHS.ptz}</tt:XAddr></tt:PTZ>` +
      `</tds:Capabilities></tds:GetCapabilitiesResponse>`,
    GetDeviceInformation: () =>
      `<tds:GetDeviceInformationResponse><tds:Manufacturer>DoggoDash</tds:Manufacturer>` +
      `<tds:Model>FakeCam C530WS</tds:Model><tds:FirmwareVersion>1.4.x-fake</tds:FirmwareVersion>` +
      `<tds:SerialNumber>${xmlEscape(cam.id)}</tds:SerialNumber><tds:HardwareId>fake</tds:HardwareId>` +
      `</tds:GetDeviceInformationResponse>`,
  };

  const media: Record<string, (body: string, base: string) => string> = {
    GetProfiles: () =>
      `<trt:GetProfilesResponse>${profiles.map(profileXml).join("")}</trt:GetProfilesResponse>`,
    GetProfile: (body) =>
      `<trt:GetProfileResponse>${profileXml(requireProfile(body)).replace(/trt:Profiles\b/g, "trt:Profile")}</trt:GetProfileResponse>`,
    GetVideoSources: () =>
      `<trt:GetVideoSourcesResponse><trt:VideoSources token="vsrc"><tt:Framerate>25</tt:Framerate>` +
      `<tt:Resolution><tt:Width>${cam.main.width}</tt:Width><tt:Height>${cam.main.height}</tt:Height>` +
      `</tt:Resolution></trt:VideoSources></trt:GetVideoSourcesResponse>`,
    GetStreamUri: (body, base) => {
      const p = requireProfile(body);
      const host = new URL(base).hostname;
      return (
        `<trt:GetStreamUriResponse><trt:MediaUri>` +
        `<tt:Uri>rtsp://${host}:${opts.rtspPort}/${p.stream.name}</tt:Uri>` +
        `<tt:InvalidAfterConnect>false</tt:InvalidAfterConnect>` +
        `<tt:InvalidAfterReboot>false</tt:InvalidAfterReboot><tt:Timeout>PT0S</tt:Timeout>` +
        `</trt:MediaUri></trt:GetStreamUriResponse>`
      );
    },
  };

  const ptz: Record<string, (body: string) => string> = {
    GetStatus: (body) => {
      requireProfile(body);
      const p = opts.ptz.position();
      // Like the camera: no space attribute, no zoom, MoveStatus always UNKNOWN.
      return (
        `<tptz:GetStatusResponse><tptz:PTZStatus>` +
        `<tt:Position><tt:PanTilt x="${p.x}" y="${p.y}"/></tt:Position>` +
        `<tt:MoveStatus><tt:PanTilt>UNKNOWN</tt:PanTilt></tt:MoveStatus>` +
        `<tt:Error>0</tt:Error><tt:UtcTime>${deviceTime().toISOString().replace(".000Z", "Z")}</tt:UtcTime>` +
        `</tptz:PTZStatus></tptz:GetStatusResponse>`
      );
    },
    ContinuousMove: (body) => {
      requireProfile(body);
      const velocity = innerOf(body, "Velocity") ?? "";
      const vx = Number(attrOf(velocity, "PanTilt", "x") ?? 0);
      const vy = Number(attrOf(velocity, "PanTilt", "y") ?? 0);
      if (!Number.isFinite(vx) || !Number.isFinite(vy)) {
        throw new SoapFault("Sender", ["ter:InvalidArgVal"], "Invalid velocity");
      }
      opts.ptz.continuousMove(vx, vy, parseDurationMs(textOf(body, "Timeout")));
      return "<tptz:ContinuousMoveResponse/>";
    },
    Stop: (body) => {
      requireProfile(body);
      if (textOf(body, "PanTilt") !== "false") opts.ptz.stop();
      return "<tptz:StopResponse/>";
    },
    GotoPreset: (body) => {
      requireProfile(body);
      opts.ptz.gotoPreset(requirePreset(body));
      return "<tptz:GotoPresetResponse/>";
    },
    SetPreset: (body) => {
      requireProfile(body);
      const name = textOf(body, "PresetName") || `Viewpoint ${opts.ptz.presets().length + 1}`;
      const token = opts.ptz.setPreset(name, textOf(body, "PresetToken") || undefined);
      return `<tptz:SetPresetResponse><tptz:PresetToken>${xmlEscape(token)}</tptz:PresetToken></tptz:SetPresetResponse>`;
    },
    RemovePreset: (body) => {
      requireProfile(body);
      opts.ptz.removePreset(requirePreset(body));
      return "<tptz:RemovePresetResponse/>";
    },
    GetPresets: (body) => {
      requireProfile(body);
      const items = opts.ptz
        .presets()
        .map(
          (p) =>
            `<tptz:Preset token="${xmlEscape(p.token)}"><tt:Name>${xmlEscape(p.name)}</tt:Name>` +
            `<tt:PTZPosition><tt:PanTilt x="${p.position.x}" y="${p.position.y}" space="${POSITION_SPACE}"/>` +
            `</tt:PTZPosition></tptz:Preset>`,
        )
        .join("");
      return `<tptz:GetPresetsResponse>${items}</tptz:GetPresetsResponse>`;
    },
  };

  const events: Record<string, () => string> = {
    GetEventProperties: () =>
      `<tev:GetEventPropertiesResponse>` +
      `<tev:TopicNamespaceLocation>http://www.onvif.org/onvif/ver10/topics/topicns.xml</tev:TopicNamespaceLocation>` +
      `<wsnt:FixedTopicSet>true</wsnt:FixedTopicSet><wstop:TopicSet><tns1:RuleEngine>` +
      `<CellMotionDetector><Motion wstop:topic="true"><tt:MessageDescription IsProperty="true">` +
      `<tt:Source><tt:SimpleItemDescription Name="VideoSourceConfigurationToken" Type="tt:ReferenceToken"/></tt:Source>` +
      `<tt:Data><tt:SimpleItemDescription Name="IsMotion" Type="xs:boolean"/></tt:Data>` +
      `</tt:MessageDescription></Motion></CellMotionDetector></tns1:RuleEngine></wstop:TopicSet>` +
      `<tev:TopicExpressionDialect>http://www.onvif.org/ver10/tev/topicExpression/ConcreteSet</tev:TopicExpressionDialect>` +
      `<tev:MessageContentFilterDialect>http://www.onvif.org/ver10/tev/messageContentFilter/ItemFilter</tev:MessageContentFilterDialect>` +
      `<tev:MessageContentSchemaLocation>http://www.onvif.org/onvif/ver10/schema/onvif.xsd</tev:MessageContentSchemaLocation>` +
      `</tev:GetEventPropertiesResponse>`,
  };

  return { device, media, ptz, events };
}

export type OnvifOutcome =
  | { kind: "ok"; xml: string }
  | { kind: "fault"; status: number; xml: string }
  | { kind: "hangup" };

/** Pure request handler: SOAP request text in, outcome out. Exported for tests. */
export function createOnvifHandler(opts: OnvifServerOptions) {
  const h = createHandlers(opts);
  return (xml: string, base: string): OnvifOutcome & { op: string } => {
    const op = parseOperation(xml);
    if (!op) {
      const f = new SoapFault("Sender", ["ter:WellFormed"], "Not a SOAP request");
      return { kind: "fault", status: 400, xml: faultXml(f), op: "?" };
    }
    try {
      let out: string | undefined;
      const ns = op.namespace;
      if (ns === NS.events) {
        const fn = h.events[op.name];
        // The cameras accept CreatePullPointSubscription and friends but hang up instead of
        // answering; DoggoDash must not depend on ONVIF events.
        if (!fn) return { kind: "hangup", op: op.name };
        out = fn();
      } else if (ns === NS.ptz) {
        out = h.ptz[op.name]?.(op.body);
      } else if (ns === NS.media) {
        out = h.media[op.name]?.(op.body, base);
      } else if (ns === NS.device || ns === undefined) {
        out = h.device[op.name]?.(op.body, base);
      }
      if (out === undefined) throw notSupported(op.name);
      return { kind: "ok", xml: envelope(out), op: op.name };
    } catch (err) {
      const f = err instanceof SoapFault ? err : new SoapFault("Receiver", [], "Internal error");
      return {
        kind: "fault",
        status: f.code === "Sender" ? 400 : 500,
        xml: faultXml(f),
        op: op.name,
      };
    }
  };
}

export async function startOnvifServer(opts: OnvifServerOptions): Promise<OnvifServer> {
  const handle = createOnvifHandler(opts);
  const calls: string[] = [];
  const log = opts.log ?? (() => {});
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (opts.isOffline?.()) {
      req.socket.destroy();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) req.socket.destroy();
      else chunks.push(c);
    });
    req.on("end", () => {
      const base = `http://${req.headers.host ?? `127.0.0.1:${opts.port ?? opts.camera.onvifPort}`}`;
      const out = handle(Buffer.concat(chunks).toString("utf8"), base);
      calls.push(out.op);
      if (calls.length > 500) calls.shift();
      if (out.kind === "hangup") {
        log(`onvif ${opts.camera.id}: ${out.op} -> hang up (like the camera)`);
        req.socket.destroy();
        return;
      }
      const status = out.kind === "ok" ? 200 : out.status;
      if (out.kind === "fault") log(`onvif ${opts.camera.id}: ${out.op} -> fault ${status}`);
      res.writeHead(status, { "Content-Type": "application/soap+xml; charset=utf-8" }).end(out.xml);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? opts.camera.onvifPort, opts.host ?? "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : (opts.port ?? opts.camera.onvifPort);
  return {
    port,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
