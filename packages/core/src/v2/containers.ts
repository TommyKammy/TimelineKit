/** Inspect shallow wire containers without invoking getters or accepting extra keys. */
type Obj = Record<string, unknown>;
const invalid = Symbol('invalid wire container');
export function record(input: unknown, keys: readonly string[]): Obj {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw invalid;
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) throw invalid;
  const descriptors = Object.getOwnPropertyDescriptors(input);
  if (Reflect.ownKeys(descriptors).length !== keys.length) throw invalid;
  const result: Obj = Object.create(null);
  for (const key of keys) {
    const d = descriptors[key];
    if (!d || !('value' in d) || !d.enumerable) throw invalid;
    result[key] = d.value;
  }
  return result;
}
export function array(input: unknown, max: number): unknown[] {
  if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype)
    throw invalid;
  const ds: Record<string, PropertyDescriptor> =
    Object.getOwnPropertyDescriptors(input);
  const n: unknown = ds.length?.value;
  if (
    typeof n !== 'number' ||
    !Number.isSafeInteger(n) ||
    n < 0 ||
    n > max ||
    Reflect.ownKeys(ds).length !== n + 1
  )
    throw invalid;
  return Array.from({ length: n }, (_, i) => {
    const d = ds[String(i)];
    if (!d || !('value' in d) || !d.enumerable) throw invalid;
    return d.value;
  });
}
