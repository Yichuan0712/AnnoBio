/**
 * An output field's allowed values, as the Prompt's field editor sets them and the canvas stores them:
 * `enum` (a fixed list of different strings) or `enumFromInput` (a Prompt input, else an input column,
 * whose cell gives each row's list). Only str and list_str fields have them. runInputBuilder.js
 * outputFieldLimits turns them into the request's enum / enum_from_input; the backend checks the reply.
 */

export const ENUM_FIELD_TYPES = ['str', 'list_str'];
/** List fields may also require at least N items (`minItems`; the request's min_items, JSON Schema minItems). */
export const LIST_FIELD_TYPES = ['list_str', 'list_float'];

/** The field's least number of items: a whole number above 0 on a list field, else 0 (no limit). */
export function fieldMinItems(field) {
  if (!LIST_FIELD_TYPES.includes(field?.type || 'str')) return 0;
  const value = field?.minItems ?? field?.min_items;
  return Number.isInteger(value) && value > 0 ? value : 0;
}

/** The field's allowed values (and least number of list items) to keep on a normalized field: {} when it has none
 *  or its type takes none. */
export function fieldAllowedValues(field) {
  const least = fieldMinItems(field);
  const minItems = least ? { minItems: least } : {};
  if (!ENUM_FIELD_TYPES.includes(field?.type || 'str')) return minItems;
  const source = String(field?.enumFromInput ?? field?.enum_from_input ?? '').trim();
  if (Array.isArray(field?.enum) && field.enum.length) return { enum: field.enum.map(String), ...minItems };
  return source ? { enumFromInput: source, ...minItems } : minItems;
}

/** The values typed in the editor: one per line (a single line may also be separated by ";" or ","). */
export function parseAllowedValuesText(text) {
  const raw = String(text ?? '');
  const parts = raw.includes('\n') ? raw.split('\n') : raw.includes(';') ? raw.split(';') : raw.split(',');
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** An error message for a fixed list, or ''. */
export function allowedValuesError(values) {
  if (!values.length) return 'Enter at least one allowed value.';
  const seen = new Set();
  for (const value of values) {
    if (seen.has(value)) return `"${value}" is listed twice.`;
    seen.add(value);
  }
  return '';
}

/** A short marker for the field's card and the schema table: "3 values", "from {genes}", or ''. */
export function allowedValuesLabel(field) {
  const limits = fieldAllowedValues(field);
  if (limits.enum) return `${limits.enum.length} allowed value${limits.enum.length === 1 ? '' : 's'}`;
  if (limits.enumFromInput) return `allowed values from {${limits.enumFromInput}}`;
  return '';
}

/** The full description, for a tooltip. */
export function allowedValuesTitle(field) {
  const limits = fieldAllowedValues(field);
  if (limits.enum) return `Allowed values: ${limits.enum.join(', ')}`;
  if (limits.enumFromInput) return `Allowed values: each row's list in input "${limits.enumFromInput}"`;
  return '';
}
