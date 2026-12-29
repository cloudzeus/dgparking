/** Επιπλέον όρος ανά πίνακα. Ό,τι δεν είναι εδώ δεν διαβάζεται απευθείας. */
const TABLE_CONDITIONS: Record<string, string> = {
  INST: "",
  MTRL: "",
  TRDR: " AND SODTYPE=13", // 13 = πελάτες
};

const OVERLAP_MS = 24 * 60 * 60 * 1000;
const FIRST_SYNC = "2022-01-01 00:00:00";

/**
 * Φίλτρο GetTable για τις αλλαγές μίας εταιρείας. Κρατά μία ημέρα επικάλυψη, ώστε να μη
 * χάνονται εγγραφές από διαφορά ώρας ανάμεσα στην εφαρμογή (UTC) και το SoftOne.
 */
export function buildDirectReadFilter(
  table: string,
  company: string | number,
  lastSyncAt: Date | null | undefined
): string | null {
  const condition = TABLE_CONDITIONS[table.toUpperCase()];
  const companyId = Number(company);
  if (condition === undefined || !Number.isInteger(companyId) || companyId <= 0) return null;

  const since = lastSyncAt
    ? new Date(lastSyncAt.getTime() - OVERLAP_MS).toISOString().slice(0, 19).replace("T", " ")
    : FIRST_SYNC;
  return `COMPANY=${companyId}${condition} AND (INSDATE>='${since}' OR UPDDATE>='${since}')`;
}
