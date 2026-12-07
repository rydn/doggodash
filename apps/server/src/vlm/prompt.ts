// The VLM request and answer (docs/phase6-design.md s4.3): a versioned prompt that says "the
// dog(s)" and never a name, 4-6 JPEG frames, and a JSON schema the provider constrains the answer
// to. Both providers share the prompt and the schema (docs/summaries-design.md 8.2): chatRequest
// builds the local llama-server body, geminiRequest the Gemini one. The answer is checked again
// here: a caption is an annotation that can be wrong, so anything malformed is rejected rather
// than stored.
import {
  CAPTION_MAX_LENGTH,
  CAPTION_MAX_WORDS,
  type CaptionBehaviours,
  DIGEST_PROSE_MAX_LENGTH,
  type GeminiMediaResolution,
  VLM_BEHAVIOURS,
  type VlmSubjectKind,
} from "@doggodash/shared";
import { z } from "zod";

/** Bump whenever the prompt or the schema changes (stored with every caption). */
export const PROMPT_VERSION = 1;
/** Enough for 30 words plus the JSON around them. */
export const MAX_ANSWER_TOKENS = 256;

const behaviourProperties = Object.fromEntries(
  VLM_BEHAVIOURS.map((b) => [b, { type: "number", minimum: 0, maximum: 1 }]),
);

/** The JSON schema of the answer (llama-server turns it into a grammar). */
export const ANSWER_SCHEMA = {
  type: "object",
  properties: {
    caption: { type: "string", minLength: 1, maxLength: CAPTION_MAX_LENGTH },
    behaviours: {
      type: "object",
      properties: behaviourProperties,
      required: [...VLM_BEHAVIOURS],
      additionalProperties: false,
    },
    dogsVisible: { type: "integer", minimum: 0, maximum: 3 },
  },
  required: ["caption", "behaviours", "dogsVisible"],
  additionalProperties: false,
} as const;

export function promptText(kind: VlmSubjectKind, frames: number): string {
  const what =
    kind === "track"
      ? "a dog moving in front of a home security camera"
      : "a moment when a dog barked near a home security camera";
  return [
    `These ${frames} frames, in time order, show ${what}.`,
    `Describe what the dog(s) do in one plain sentence of at most ${CAPTION_MAX_WORDS} words.`,
    'Say "the dog" or "the dogs"; never guess a name or a breed.',
    "Score how likely each behaviour is (0 = not seen, 1 = clearly seen): eating, digging,",
    "toileting, drinking, playing, sleeping. Count the dogs visible (0 to 3).",
    "Answer with JSON only.",
  ].join(" ");
}

/** The /v1/chat/completions body for these frames (JPEG bytes). */
export function chatRequest(kind: VlmSubjectKind, frames: readonly Buffer[]) {
  return {
    temperature: 0,
    max_tokens: MAX_ANSWER_TOKENS,
    stream: false,
    response_format: {
      type: "json_schema",
      json_schema: { name: "caption", strict: true, schema: ANSWER_SCHEMA },
    },
    messages: [
      {
        role: "user",
        content: [
          ...frames.map((jpeg) => ({
            type: "image_url",
            image_url: { url: `data:image/jpeg;base64,${jpeg.toString("base64")}` },
          })),
          { type: "text", text: promptText(kind, frames.length) },
        ],
      },
    ],
  };
}

/**
 * ANSWER_SCHEMA for Gemini's responseJsonSchema with only the keywords it is documented to take
 * everywhere (type, properties, required, minimum, maximum, maxLength): 8.10.
 */
export function geminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(geminiSchema);
  if (schema === null || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "properties") {
      out[key] = Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, geminiSchema(v)]),
      );
    } else if (["type", "required", "minimum", "maximum", "maxLength"].includes(key)) {
      out[key] = value;
    }
  }
  return out;
}

/** Gemini's answer budget: the JSON plus LOW thinking. */
export const GEMINI_MAX_OUTPUT_TOKENS = 1024;

const MEDIA_RESOLUTION = {
  low: "MEDIA_RESOLUTION_LOW",
  medium: "MEDIA_RESOLUTION_MEDIUM",
} as const satisfies Record<GeminiMediaResolution, string>;

function geminiConfig(schema: unknown, mediaResolution: GeminiMediaResolution | null) {
  return {
    responseMimeType: "application/json",
    responseJsonSchema: geminiSchema(schema),
    maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS,
    thinkingConfig: { thinkingLevel: "LOW" },
    ...(mediaResolution ? { mediaResolution: MEDIA_RESOLUTION[mediaResolution] } : {}),
  };
}

/**
 * The Gemini generateContent body for these frames: the inline JPEGs and the fixed prompt,
 * nothing else (no names, camera ids, times or ids).
 */
export function geminiRequest(
  kind: VlmSubjectKind,
  frames: readonly Buffer[],
  mediaResolution: GeminiMediaResolution,
) {
  return {
    contents: [
      {
        role: "user",
        parts: [
          ...frames.map((jpeg) => ({
            inlineData: { mimeType: "image/jpeg", data: jpeg.toString("base64") },
          })),
          { text: promptText(kind, frames.length) },
        ],
      },
    ],
    generationConfig: geminiConfig(ANSWER_SCHEMA, mediaResolution),
  };
}

/** The digest prose answer: {prose}. */
export const PROSE_SCHEMA = {
  type: "object",
  properties: { prose: { type: "string", minLength: 1, maxLength: DIGEST_PROSE_MAX_LENGTH } },
  required: ["prose"],
  additionalProperties: false,
} as const;

/** Text-only chat body for digest prose on the local server. */
export function proseChatRequest(input: string) {
  return {
    temperature: 0,
    max_tokens: 400,
    stream: false,
    response_format: {
      type: "json_schema",
      json_schema: { name: "prose", strict: true, schema: PROSE_SCHEMA },
    },
    messages: [{ role: "user", content: input }],
  };
}

/** Text-only Gemini body for digest prose. */
export function geminiProseRequest(input: string) {
  return {
    contents: [{ role: "user", parts: [{ text: input }] }],
    generationConfig: geminiConfig(PROSE_SCHEMA, null),
  };
}

/** The {prose} text of an answer, or null (trimmed, at most DIGEST_PROSE_MAX_LENGTH). */
export function parseProseText(content: string): string | null {
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch {
    return null;
  }
  const prose = (json as { prose?: unknown })?.prose;
  if (typeof prose !== "string") return null;
  const text = prose
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length === 0 || text.length > DIGEST_PROSE_MAX_LENGTH) return null;
  return text;
}

/** The message content of a chat completion response, or null. */
export function chatContent(response: unknown): string | null {
  const content = (response as { choices?: { message?: { content?: unknown } }[] })?.choices?.[0]
    ?.message?.content;
  return typeof content === "string" ? content : null;
}

const unit = z
  .number()
  .finite()
  .transform((v) => Math.min(1, Math.max(0, v)));

const answerSchema = z.object({
  caption: z.string(),
  behaviours: z.object(
    Object.fromEntries(VLM_BEHAVIOURS.map((b) => [b, unit])) as Record<
      (typeof VLM_BEHAVIOURS)[number],
      typeof unit
    >,
  ),
  dogsVisible: z.number().finite(),
});

export interface Answer {
  text: string;
  behaviours: CaptionBehaviours;
  dogsVisible: number;
}

/** Collapse whitespace, keep at most CAPTION_MAX_WORDS words and CAPTION_MAX_LENGTH chars. */
export function cleanCaption(raw: string): string {
  const words = raw
    .replace(/\p{Cc}/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  let text = words.slice(0, CAPTION_MAX_WORDS).join(" ");
  if (text.length > CAPTION_MAX_LENGTH) text = text.slice(0, CAPTION_MAX_LENGTH).trimEnd();
  return text;
}

/** The answer in a chat completion response, or null when it is not one we can store. */
export function parseAnswer(response: unknown): Answer | null {
  const content = chatContent(response);
  return content === null ? null : parseAnswerText(content);
}

/** The answer in a JSON text (either provider), or null when it is not one we can store. */
export function parseAnswerText(content: string): Answer | null {
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch {
    return null;
  }
  const parsed = answerSchema.safeParse(json);
  if (!parsed.success) return null;
  const text = cleanCaption(parsed.data.caption);
  if (text.length === 0) return null;
  return {
    text,
    behaviours: parsed.data.behaviours,
    dogsVisible: Math.min(3, Math.max(0, Math.round(parsed.data.dogsVisible))),
  };
}
