/**
 * Shared helpers for MCP tool results with typed outputs (outputSchema + structuredContent).
 */

/**
 * Builds a successful tool result carrying both the human/LLM-readable JSON text block
 * and machine-readable `structuredContent` for MCP clients and code mode.
 *
 * The data is normalized through a JSON round-trip so `structuredContent` is exactly the
 * same JSON-safe plain value the text block shows: `pg` returns `Date` objects for
 * timestamp/date columns (JSON turns them into ISO-8601 strings), `undefined` properties
 * are dropped, and `Buffer` becomes `{ type: "Buffer", data: [...] }`. Without this,
 * SDK v2's outputSchema validation could reject raw `Date` instances.
 */
export function jsonResult<T extends Record<string, unknown> = Record<string, unknown>>(data: unknown): {
  content: [{ type: "text"; text: string }];
  structuredContent: T;
} {
  const text = JSON.stringify(data, null, 2);
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: JSON.parse(text) as T
  };
}

/**
 * Builds a tool error result. Error results carry no `structuredContent` and are exempt
 * from outputSchema validation (per the MCP spec and SDK v2).
 */
export function errorResult(err: unknown): {
  isError: true;
  content: [{ type: "text"; text: string }];
} {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: JSON.stringify({ error: message }, null, 2) }]
  };
}
