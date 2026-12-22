import { STOCK_UNITS } from '@/lib/industries';
import { stockSpreadsheetColumnLimit, stockSpreadsheetRowLimit } from '@/lib/imports/stock-intake-file';
import { stockColumn, stockColumns, type StockColumn } from '@/lib/imports/stock-intake-columns';
import type { ImportRow } from '@/lib/imports/preview';

export class StockSpreadsheetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StockSpreadsheetError';
  }
}

const fallbackRowLimit = 40;
const unitAliases = new Map<string, string>(STOCK_UNITS.flatMap(unit => {
  const code = unit.toLowerCase();
  return [[code, unit], [code + 's', unit]];
}));
for (const [name, unit] of [
  ['pc', 'piece'], ['pcs', 'piece'], ['kilogram', 'kg'], ['kilograms', 'kg'], ['gram', 'g'], ['grams', 'g'],
  ['litre', 'L'], ['litres', 'L'], ['liter', 'L'], ['liters', 'L'], ['millilitre', 'mL'], ['millilitres', 'mL'],
  ['gallon', 'keg'], ['gallons', 'keg'], ['jerrycan', 'keg'], ['jerrycans', 'keg'], ['can', 'tin'], ['cans', 'tin'],
]) unitAliases.set(name, unit);

interface TableRow { line: number; cells: string[] }

function csvDelimiter(text: string) {
  const header = text.split(/\r\n|\r|\n/).find(line => line.trim())?.replace(/"(?:[^"]|"")*"/g, '') ?? '';
  return [',', ';', '\t'].reduce((detected, candidate) =>
    header.split(candidate).length > header.split(detected).length ? candidate : detected);
}

function parseTable(text: string, delimiter: string, kind: 'csv' | 'xlsx'): TableRow[] {
  const rows: TableRow[] = [];
  let cells: string[] = [];
  let value = '';
  let line = 1;
  let startLine = 1;
  let quoted = false;
  let quoteClosed = false;
  const appendCell = () => {
    cells.push(value);
    if (cells.length > stockSpreadsheetColumnLimit) throw new StockSpreadsheetError('Use up to 64 columns in one stock spreadsheet.');
    value = '';
    quoteClosed = false;
  };
  const appendRow = () => {
    appendCell();
    if (cells.some(cell => cell.trim())) {
      rows.push({ line: startLine, cells });
      if (rows.length > stockSpreadsheetRowLimit + 1) throw new StockSpreadsheetError('Use up to 1,000 stock rows below the header.');
    }
    cells = [];
  };

  const input = text.replace(/^\uFEFF/u, '');
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (char === '\r' || char === '\n') {
      if (char === '\r' && input[i + 1] === '\n') i++;
      if (!quoted || kind === 'csv') line++;
      if (quoted) value += '\n';
      else { appendRow(); startLine = line; }
    } else if (quoted) {
      if (char === '"' && input[i + 1] === '"') { value += '"'; i++; }
      else if (char === '"') { quoted = false; quoteClosed = true; }
      else value += char;
    } else if (char === delimiter) appendCell();
    else if (quoteClosed) throw new StockSpreadsheetError(`Check the quoted cell beginning on line ${startLine} in the spreadsheet.`);
    else if (char === '"' && !value) quoted = true;
    else value += char;
  }
  if (quoted) throw new StockSpreadsheetError(`Check the quoted cell beginning on line ${startLine} in the spreadsheet.`);
  appendRow();
  return rows;
}

function normalizeStockUnit(value: string) {
  return unitAliases.get(value.toLowerCase().replace(/\.$/, '')) ?? 'unknown';
}

function plainText(value: string, maxLength: number) {
  const clean = value.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  return clean.length <= maxLength ? clean : '';
}

function ungroup(value: string) {
  return /^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(value) ? value.replaceAll(',', '') : value;
}

function normalized(field: StockColumn, value: string) {
  if (field === 'name') return plainText(value, 255);
  if (field === 'sku' || field === 'barcode') return plainText(value, 100);
  if (field === 'source_unit') return plainText(value, 48);
  if (field === 'opening_stock') {
    const quantity = ungroup(value.trim());
    return /^\d{1,10}$/.test(quantity) && Number(quantity) > 0 && Number(quantity) <= 2147483647 ? quantity : '';
  }
  const amount = ungroup(value.trim().replace(/^₦\s*/u, ''));
  return /^\d{1,10}(?:\.\d{1,2})?$/.test(amount) ? amount : '';
}

function toDraft(reference: string, cells: Record<StockColumn, string>): ImportRow {
  const sourceUnit = cells.source_unit;
  return { ...cells, source_reference: reference, ...(sourceUnit ? { stock_unit: normalizeStockUnit(sourceUnit) } : {}) };
}

export type StockSpreadsheet = { rows: ImportRow[] } | {
  providerText: string;
  validateProviderRows: (rows: ImportRow[]) => ImportRow[];
};

export function prepareStockSpreadsheet(kind: 'csv' | 'xlsx', text: string): StockSpreadsheet {
  if (text.includes('\0')) throw new StockSpreadsheetError('Save the spreadsheet in UTF-8 without null characters.');
  const delimiter = kind === 'csv' ? csvDelimiter(text) : '\t';
  const [header, ...records] = parseTable(text, delimiter, kind);
  if (!header || records.length === 0) throw new StockSpreadsheetError('Add at least one stock row below the spreadsheet header.');
  if (records.some(record => record.cells.slice(header.cells.length).some(cell => cell.trim())))
    throw new StockSpreadsheetError('Every stock value must have a spreadsheet column header.');

  const index = new Map<StockColumn, number>();
  for (const [position, label] of header.cells.entries()) {
    const field = stockColumn(label);
    if (!field) continue;
    if (index.has(field)) throw new StockSpreadsheetError(`The spreadsheet has more than one column for ${field.replaceAll('_', ' ')}. Keep the column you want the review to use.`);
    index.set(field, position);
  }
  const reference = (row: TableRow) => `${kind === 'csv' ? 'CSV line' : 'Worksheet row'} ${row.line}`;
  // A text or numeric identity alone is insufficient to identify the table as
  // a stock list. Where two structural headers are recognized, optional data
  // such as a missing cost remains blank for review.
  if ((index.has('name') || index.has('sku') || index.has('barcode')) && index.has('opening_stock')) {
    return { rows: records.map(record => {
      const cells = {} as Record<StockColumn, string>;
      for (const field of stockColumns) cells[field] = normalized(field, record.cells[index.get(field) ?? -1] ?? '');
      return toDraft(reference(record), cells);
    }) };
  }

  if (records.length > fallbackRowLimit) throw new StockSpreadsheetError('Use Product name and Quantity headers for spreadsheets with more than 40 stock rows.');
  const providerText = [['Source reference', ...header.cells], ...records.map(record => [reference(record), ...record.cells])]
    .map(cells => cells.map(cell => cell.replace(/[\t\r\n]/g, ' ')).join('\t')).join('\n');
  return { providerText, validateProviderRows: rows => {
    const output = new Map(rows.map(row => [row.source_reference, row]));
    if (output.size !== records.length || rows.length !== records.length || records.some(record => !output.has(reference(record)))) {
      throw new StockSpreadsheetError('The assistant could not verify every spreadsheet row. Rename the key columns Product name and Quantity, then retry.');
    }
    return records.map(record => {
      const extracted = output.get(reference(record));
      const cells = {} as Record<StockColumn, string>;
      for (const field of stockColumns) {
        const known = index.get(field);
        if (known !== undefined) { cells[field] = normalized(field, record.cells[known] ?? ''); continue; }
        const suggestedIdentifier = field === 'name' || field === 'sku' || field === 'barcode';
        const proposed = suggestedIdentifier ? normalized(field, String(extracted?.[field] ?? '')) : '';
        cells[field] = proposed && record.cells.some((cell, column) => !stockColumn(header.cells[column] ?? '') && normalized(field, cell) === proposed) ? proposed : '';
      }
      return toDraft(reference(record), cells);
    });
  } };
}
