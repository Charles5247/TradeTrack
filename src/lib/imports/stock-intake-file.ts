import { stockColumn, type StockColumn } from './stock-intake-columns';

export const stockSpreadsheetTextLimit = 200_000;
export const stockSpreadsheetRowLimit = 1000;
export const stockSpreadsheetColumnLimit = 64;

export interface StockIntakeSpreadsheet {
  kind: 'csv' | 'xlsx';
  text: string;
  file_name: string;
}

export async function readStockIntakeSpreadsheet(file: File): Promise<StockIntakeSpreadsheet> {
  if (!/\.(csv|xlsx)$/i.test(file.name)) throw new Error('Choose a CSV or XLSX file.');
  if (/\.csv$/i.test(file.name)) {
    if (file.size > stockSpreadsheetTextLimit * 4) throw new Error('Split the spreadsheet into smaller files.');
    return checkedSource('csv', await file.text(), file.name);
  }

  if (file.size > 20 * 1024 * 1024) throw new Error('Files must be smaller than 20 MB.');
  const XLSX = await import('xlsx');
  const book = XLSX.read(await file.arrayBuffer(), {
    type: 'array', cellDates: false, cellNF: true, sheetRows: stockSpreadsheetRowLimit + 2,
  });
  if (book.SheetNames.length !== 1) throw new Error('Export one worksheet at a time so no records are silently omitted.');
  const sheet = book.Sheets[book.SheetNames[0]];
  const fullRange = sheet?.['!fullref'] ?? sheet?.['!ref'];
  if (!sheet || !fullRange) throw new Error('The worksheet has no rows to review.');
  const range = XLSX.utils.decode_range(fullRange);
  if (range.e.r > stockSpreadsheetRowLimit || range.e.c - range.s.c >= stockSpreadsheetColumnLimit)
    throw new Error('Use up to 1,000 rows below the header and 64 columns per worksheet.');

  // Keep original worksheet row numbers, including blanks, and quote cells
  // containing tabs, newlines or quote marks before sending their text evidence.
  const rows: string[] = Array.from({ length: range.s.r }, () => '');
  let columns: Array<StockColumn | undefined> | undefined;
  let length = rows.length;
  for (let row = range.s.r; row <= range.e.r; row++) {
    const values: string[] = [];
    for (let column = range.s.c; column <= range.e.c; column++) {
      const cell = sheet[XLSX.utils.encode_cell({ r: row, c: column })];
      const field = columns?.[column - range.s.c];
      const amount = field === 'opening_stock' || field === 'cost_price' || field === 'selling_price';
      // Keep the displayed formatting of identifiers, including leading zeros.
      // Numeric stock fields use the raw cell to expose any hidden precision.
      const value = cell?.t === 'n' && amount && !XLSX.SSF.is_date(cell.z ?? '')
        ? String(cell.v) : cell ? XLSX.utils.format_cell(cell) : '';
      values.push(value);
    }
    if (!columns && values.some(value => value.trim())) columns = values.map(stockColumn);
    const record = values.map(value => `"${value.replaceAll('"', '""')}"`).join('\t');
    length += record.length + 1;
    if (length > stockSpreadsheetTextLimit) throw new Error('Split the spreadsheet into smaller files.');
    rows.push(record);
  }
  return checkedSource('xlsx', rows.join('\n'), file.name);
}

function checkedSource(kind: StockIntakeSpreadsheet['kind'], text: string, file_name: string): StockIntakeSpreadsheet {
  if (!text.trim()) throw new Error('The spreadsheet has no rows to review.');
  if (text.length > stockSpreadsheetTextLimit) throw new Error('Split the spreadsheet into smaller files.');
  return { kind, text, file_name };
}
