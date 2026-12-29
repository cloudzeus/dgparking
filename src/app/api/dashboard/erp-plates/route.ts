import { NextResponse } from "next/server";
import { denyUnlessStaff } from "@/lib/require-staff";
import { fetchErpStays } from "@/lib/parking-reconcile";
import { wallClockNow } from "@/lib/parking-time";

/**
 * GET /api/dashboard/erp-plates
 *
 * Οι πινακίδες των τελευταίων δύο ημερών στο ψηφιακό πελατολόγιο του ERP. Το
 * ταμπλό τις ζητά αφού ανοίξει, ώστε να μην περιμένει το SoftOne για να φανεί.
 *
 * Η απάντηση κρατιέται 30 δευτερόλεπτα για όλες τις οθόνες μαζί.
 */
const TTL_MS = 30_000;
let cached: { loadedAt: number; plates: Promise<string[]> } | null = null;

async function readErpPlates(): Promise<string[]> {
  const now = wallClockNow();
  const stays = await fetchErpStays(new Date(now.getTime() - 2 * 24 * 3600 * 1000), now);
  return [...new Set(stays.map((s) => s.plate))];
}

function erpPlates(): Promise<string[]> {
  if (cached && Date.now() - cached.loadedAt < TTL_MS) return cached.plates;
  const entry = { loadedAt: Date.now(), plates: readErpPlates() };
  cached = entry;
  // Μια αποτυχία δεν πρέπει να μείνει στη μνήμη.
  entry.plates.catch(() => {
    if (cached === entry) cached = null;
  });
  return entry.plates;
}

export async function GET() {
  const denied = await denyUnlessStaff();
  if (denied) return denied;

  try {
    return NextResponse.json({ success: true, plates: await erpPlates() });
  } catch (error) {
    console.error("[DASHBOARD] Το ψηφιακό πελατολόγιο δεν διαβάστηκε:", error);
    return NextResponse.json({ success: false, plates: [] }, { status: 502 });
  }
}
