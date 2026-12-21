import { isImageCell, isPdfCell, inputValues } from './datasetContent.js';

const ASSET_KINDS = {
  image: { test: isImageCell, refType: 'image_ref', label: 'Image' },
  pdf: { test: isPdfCell, refType: 'pdf_ref', label: 'PDF' },
};

// One compiler shared by manual/Agent runs, Review verification and optimization. An input's kind is its
// cell's: an image or PDF cell is attached as files, anything else is text.
export function compileInput(template, values) {
  const content = [];
  const attached = new Set();
  const appendText = (text) => {
    if (!text) return;
    const last = content.at(-1);
    if (last?.type === 'text') last.text += text;
    else content.push({ type: 'text', text });
  };
  let end = 0;
  const pattern = /(?<!\{)\{([^{}]+)\}(?!\})/g;
  for (const match of String(template).matchAll(pattern)) {
    appendText(template.slice(end, match.index));
    const key = match[1];
    const value = values[key];
    const assetKind = Object.values(ASSET_KINDS).find(({ test }) => test(value));
    if (!Object.prototype.hasOwnProperty.call(values, key)) {
      appendText(match[0]);
    } else if (assetKind) {
      if (!value.assetIds.length) throw new Error(`Missing ${assetKind.label.toLowerCase()} for "${key}".`);
      appendText(`\n[${assetKind.label}s: ${key}]\n`);
      if (!attached.has(key)) value.assetIds.forEach((asset_id, index) => {
        content.push({ type: assetKind.refType, asset_id, input_name: key, index });
      });
      attached.add(key);
    } else {
      appendText(String(value ?? ''));
    }
    end = match.index + match[0].length;
  }
  appendText(template.slice(end));
  return { content: content.length ? content : [{ type: 'text', text: '' }] };
}

/**
 * An output field's allowed values as POST /api/run takes them: `enum` (a fixed list) or
 * `enum_from_input` (a Prompt input, else an input column, whose cell gives each row's list).
 */
export function outputFieldLimits(field) {
  const source = String(field?.enum_from_input ?? field?.enumFromInput ?? '').trim();
  const least = field?.min_items ?? field?.minItems;
  return {
    ...(Array.isArray(field?.enum) && field.enum.length ? { enum: field.enum.slice() } : {}),
    ...(source ? { enum_from_input: source } : {}),
    ...(Number.isInteger(least) && least > 0 && ['list_str', 'list_float'].includes(field?.type) ? { min_items: least } : {}),
  };
}

/** The sample's enum_values ({field key: the cell}) for fields whose allowed values come from the row. */
function withEnumValues(sample, fields, cellFor) {
  const values = {};
  for (const field of fields || []) {
    const source = outputFieldLimits(field).enum_from_input;
    if (!source) continue;
    const cell = cellFor(source);
    if (cell !== undefined) values[field.key] = Array.isArray(cell) || typeof cell === 'string' ? cell : String(cell ?? '');
  }
  return Object.keys(values).length ? { ...sample, enum_values: values } : sample;
}

export function compileRows(template, headers, rows, mapping, fields = []) {
  return rows.map((row) => {
    try {
      const sample = compileInput(template, inputValues(headers, row, mapping));
      return withEnumValues(sample, fields, (source) => {
        const column = mapping?.[source] || (headers.includes(source) ? source : null);
        const index = column == null ? -1 : headers.indexOf(column);
        return index < 0 ? undefined : row[index];
      });
    } catch (error) { return { content: [], error: error.message }; }
  });
}

export function compileReviewInputs(template, entries, fields = []) {
  return entries.map(([, { row }]) => {
    try {
      const values = row.row_input || {};
      return withEnumValues(compileInput(template, values), fields, (source) => values[source]);
    } catch (error) { return { content: [], error: error.message }; }
  });
}
