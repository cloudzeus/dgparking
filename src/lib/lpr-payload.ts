/**
 * Οι κάμερες στέλνουν τις φωτογραφίες ως base64 μέσα στο JSON. Τα αρχεία
 * ανεβαίνουν στο BunnyCDN, οπότε αντίγραφό τους στη βάση ή στα logs είναι
 * καθαρό βάρος (~270 KB ανά πέρασμα).
 */
const MAX_TEXT_LENGTH = 4096;

/** Αντίγραφο του μηνύματος χωρίς τις εικόνες. Δεν αλλάζει το αρχικό. */
export function withoutImages<T>(value: T): T {
  if (typeof value === "string") {
    return (value.length > MAX_TEXT_LENGTH
      ? `[αφαιρέθηκε: ${Math.round(value.length / 1024)} KB]`
      : value) as T;
  }
  if (Array.isArray(value)) return value.map((v) => withoutImages(v)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, withoutImages(v)])
    ) as T;
  }
  return value;
}
