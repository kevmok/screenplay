/**
 * Checks a value against the part of JSON Schema the MCP tools declare: type, properties,
 * required and items. An MCP client checks a tool's structuredContent against its outputSchema the
 * same way. Returns what does not match, one line each.
 */
export function mismatches(schema: Record<string, unknown>, value: unknown, at = "$"): string[] {
  const known = new Set([
    "type",
    "properties",
    "required",
    "items",
    "description",
    "minimum",
    "maximum",
    "enum",
  ]);
  const unknown = Object.keys(schema).filter((k) => !known.has(k));
  if (unknown.length) return [`${at}: the checker does not know ${unknown.join(", ")}`];
  const type = schema.type as string | undefined;
  const is: Record<string, (v: unknown) => boolean> = {
    object: (v) => typeof v === "object" && v !== null && !Array.isArray(v),
    array: Array.isArray,
    string: (v) => typeof v === "string",
    number: (v) => typeof v === "number" && Number.isFinite(v),
    integer: Number.isInteger,
    boolean: (v) => typeof v === "boolean",
  };
  if (type && !is[type](value))
    return [`${at}: ${JSON.stringify(value)?.slice(0, 60)} is not ${type}`];
  const out: string[] = [];
  if (type === "object") {
    const o = value as Record<string, unknown>;
    for (const key of (schema.required as string[] | undefined) ?? [])
      if (!(key in o)) out.push(`${at}.${key} is missing`);
    for (const [key, sub] of Object.entries(
      (schema.properties as Record<string, Record<string, unknown>> | undefined) ?? {},
    ))
      if (o[key] !== undefined) out.push(...mismatches(sub, o[key], `${at}.${key}`));
  }
  if (type === "array" && schema.items)
    (value as unknown[]).forEach((v, i) =>
      out.push(...mismatches(schema.items as Record<string, unknown>, v, `${at}[${i}]`)),
    );
  return out;
}
