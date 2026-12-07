import { z } from "zod";

/**
 * JSON Schema for an LLM tool's input, derived from a zod 4 schema.
 *
 * Uses the "input" side so fields with `.default()` are emitted as optional
 * (the model may omit them), and strips `$schema` since tool input schemas
 * are plain JSON Schema objects.
 */
export function toolInputJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { target: "draft-7", io: "input" }) as Record<string, unknown>;
  const { $schema: _ignored, ...rest } = json;
  return rest;
}
