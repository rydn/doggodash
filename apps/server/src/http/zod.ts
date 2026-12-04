import type { FastifySchemaCompiler, FastifySerializerCompiler } from "fastify";
import type { z } from "zod";

// A small replacement for fastify-type-provider-zod (its peers pull @fastify/swagger): route
// schemas are the zod schemas of @doggodash/shared/api, parsed on the way in and out.

/** Validates params, querystring and body; the parsed (coerced, defaulted) value replaces the input. */
export const zodValidatorCompiler: FastifySchemaCompiler<z.ZodType> = ({ schema }) => {
  return (data: unknown) => {
    const result = schema.safeParse(data);
    return result.success ? { value: result.data } : { error: result.error };
  };
};

/** Serialises a response through its schema: unknown fields are stripped, wrong shapes throw (500). */
export const zodSerializerCompiler: FastifySerializerCompiler<z.ZodType> = ({ schema }) => {
  return (data: unknown) => JSON.stringify(schema.parse(data));
};
