export function isValidPhoneNumber(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const phone = value.trim();
  const digits = phone.replace(/\D/g, '');
  return phone.length <= 30
    && /^\+?[0-9\s().-]+$/.test(phone)
    && digits.length >= 7
    && digits.length <= 15;
}
