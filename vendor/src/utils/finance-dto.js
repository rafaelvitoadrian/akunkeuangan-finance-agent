export {normalizeAccountDto as normalizeAccount, normalizeCategoryDto as normalizeCategory, normalizeTransactionDto as normalizeTransaction} from './dto.js';
export function financeRows(response) {
  const rows = Array.isArray(response) ? response : response?.data;
  return Array.isArray(rows) ? rows.filter(Boolean) : [];
}
export function financeRecord(response) {
  if (response == null || response === '') return null;
  return typeof response === 'object' && Object.hasOwn(response,'data') ? response.data : response;
}
