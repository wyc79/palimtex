/**
 * Deterministic JSON serialization with recursively sorted object keys.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => {
      const serialized = canonicalJson(item);
      return serialized === undefined ? 'null' : serialized;
    });
    return `[${items.join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const v = obj[key];
    if (v === undefined) {
      continue;
    }
    const serialized = canonicalJson(v);
    if (serialized !== undefined) {
      parts.push(`${JSON.stringify(key)}:${serialized}`);
    }
  }
  return `{${parts.join(',')}}`;
}
