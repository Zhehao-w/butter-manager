import type { SaveDocument, SaveField } from './saveEditorTypes';

// Pickle and Godot IDs can be traversal indices. Only match unambiguous paths.
function indexFields(doc: SaveDocument) {
  const fields = new Map<string, SaveField | null>();
  const excluded = new Set<string>();
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { path } of doc.fields) {
    if (seen.has(path)) duplicates.add(path);
    seen.add(path);
  }
  const parents = new Map<string, string>();
  for (const field of doc.fields) {
    const { path, kind, value, type_name: type } = field;
    // A set has no stable positions. Godot also uses ordinal placeholders for complex keys.
    if (
      duplicates.has(path) ||
      type === 'set' ||
      type === 'frozenset' ||
      (field.parent_id && excluded.has(field.parent_id)) ||
      /\/\[键 \d+\](?:\/|$)/.test(path)
    ) {
      excluded.add(field.id);
      continue;
    }
    // Compare container ancestry and typed keys, never traversal ordinals.
    const parent = field.parent_id ? parents.get(field.parent_id) : '';
    const keyType = field.key_type ?? field.id.match(/\/([di])\d+$/)?.[1] ?? '';
    const structure = parent + JSON.stringify([keyType, kind === 'container' ? type : null]);
    if (kind === 'container') parents.set(field.id, structure);
    if (!path) continue;
    if (kind === 'container' || kind === 'readonly' || kind === 'string_set') continue;
    const safe =
      typeof value !== 'number' ||
      (Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER);
    fields.set(JSON.stringify([path, structure]), safe ? field : null);
  }
  return fields;
}

type Difference = {
  before: SaveField;
  after: SaveField;
  delta?: number;
};

// Use the same shortest decimal representation shown in the two value columns.
function decimalParts(value: number) {
  const [mantissa, exponent = '0'] = String(value).split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  return { coefficient: BigInt(whole + fraction), power: Number(exponent) - fraction.length };
}

function deltaOf(a: number, b: number) {
  const delta = b - a;
  if (Number.isInteger(a) && Number.isInteger(b))
    return Number.isSafeInteger(delta) ? delta : undefined;
  // Align decimal places before subtracting so a large common prefix cannot hide a small change.
  const left = decimalParts(a);
  const right = decimalParts(b);
  const power = Math.min(left.power, right.power);
  const scaled = (part: ReturnType<typeof decimalParts>) =>
    part.coefficient * 10n ** BigInt(part.power - power);
  return Number(`${scaled(right) - scaled(left)}e${power}`);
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
