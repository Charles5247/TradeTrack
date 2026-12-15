// Strip recognizable contact PII before storing intake source text or sending it to AI providers.
// International (+ or 00 prefix, including optional (0) trunk prefix) and Nigerian local
// 11-digit mobile numbers (070/071/080/081/090/091) are scrubbed while 12-14 digit EAN/UPC
// barcodes and hyphen-prefixed/suffixed SKUs remain untouched.
// Only literal spaces and hyphens are matched between groups so TSV/XLSX tab (\t)
// and newline (\n) boundaries are never merged.
const INTL_FORMATTED_BODY =
  '(?:\\d{1,3}|\\(\\d{1,3}\\))(?:' +
  '[ -]?\\(0\\)[ -]?(?:\\d{8,11}|(?:\\((?!0\\))\\d{1,4}\\)[ -]?|\\d{1,4}[ -])(?:\\d{6,8}|\\d{3,4}[ -]\\d{3,4}))' +
  '|[ -]\\d{8,11}' +
  '|(?:[ -]?\\((?!0\\))\\d{1,4}\\)[ -]?|[ -]\\d{1,4}[ -])(?:\\d{6,8}|\\d{3,4}[ -]\\d{3,4})' +
  ')';

const PLUS_PHONE_RE = new RegExp(`\\+(?:\\d{10,15}|${INTL_FORMATTED_BODY})\\b`, 'g');
const DOUBLE_ZERO_PHONE_RE = new RegExp(`(?<![\\w-])00 ?${INTL_FORMATTED_BODY}\\b(?![-\\w])`, 'g');
const LOCAL_NG_PHONE_RE = /(?<![\w-])0[789][01]\d[ -]?\d{3}[ -]?\d{4}\b(?![-\w])/g;

export function scrubStockIntakePii(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email removed]')
    .replace(PLUS_PHONE_RE, '[phone removed]')
    .replace(DOUBLE_ZERO_PHONE_RE, '[phone removed]')
    .replace(LOCAL_NG_PHONE_RE, '[phone removed]');
}
