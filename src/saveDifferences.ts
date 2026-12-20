import type { SaveDocument, SaveField } from './saveEditorTypes';

// Pickle and Godot IDs can be traversal indices. Only match unambiguous paths.
function indexFields(doc: SaveDocument) {
  const fields = new Map<string, SaveField | null>();
  const excluded = new Set<string>();
  for (const field of doc.fields) {
    const { path, kind, value, type_name: type } = field;
    // A set has no stable positions. Godot also uses ordinal placeholders for complex keys.
    if (
      type === 'set' ||
      type === 'frozenset' ||
      (field.parent_id && excluded.has(field.parent_id)) ||
      /\/\[键 \d+\](?:\/|$)/.test(path)
    ) {
      excluded.add(field.id);
      continue;
    }
    if (!path) continue;
    if (fields.has(path) || kind === 'container' || kind === 'readonly' || kind === 'string_set') {
      fields.set(path, null);
      continue;
    }
    const safe =
      typeof value !== 'number' ||
      (Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER);
    fields.set(path, safe ? field : null);
  }
  return fields;
}

type Difference = {
  before: SaveField;
  after: SaveField;
  delta?: number;
};

function deltaOf(a: number, b: number) {
  const delta = b - a;
  if (Number.isInteger(a) && Number.isInteger(b))
    return Number.isSafeInteger(delta) ? delta : undefined;
  // Remove floating point noise for ordinary decimal increments, without rounding small changes to zero.
  const rounded = Number(delta.toPrecision(12));
  return Math.abs(delta - rounded) <= Number.EPSILON * Math.max(Math.abs(a), Math.abs(b))
    ? rounded
    : delta;
}

export function compareSaves(left: SaveDocument, right: SaveDocument) {
  const target = indexFields(right);
  const changes: Difference[] = [];
  let matched = 0;
  for (const [path, before] of indexFields(left)) {
    const after = target.get(path);
    if (!before || !after || before.category !== after.category) continue;
    matched++;
    const a = before.value;
    const b = after.value;
    if (a === b) continue;
    changes.push({
      before,
      after,
      delta: typeof a === 'number' && typeof b === 'number' ? deltaOf(a, b) : undefined,
    });
  }
  return { changes, matched };
}

export const valueText = (field: SaveField) => String(field.value);
export const displayValue = (field: SaveField) =>
  typeof field.value === 'string' ? JSON.stringify(field.value) : valueText(field);
