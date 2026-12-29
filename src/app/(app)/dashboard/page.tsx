import { auth } from "@/lib/auth";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { activeContractWhere } from "@/lib/contract-active";
import { DeviationSummary } from "@/components/dashboard/deviation-summary";
import { fetchErpStays } from "@/lib/parking-reconcile";
import { wallClockNow } from "@/lib/parking-time";
import { getContractInfoByPlate, loadContractSource } from "@/lib/contract-cars";
import { DashboardClient } from "@/components/dashboard/dashboard-client";

/**
 * Ο πίνακας ελέγχου υπολογίζεται ΠΑΝΤΑ από την αρχή.
 *
 * Οι μετρητές του («μέσα τώρα», σειρά οχήματος ανά σύμβαση) βγαίνουν από την
 * απογραφή αυτή τη στιγμή, και το ταμπλό ζητά νέο render σε κάθε πέρασμα
 * κάμερας. Ένα αποθηκευμένο render θα έδινε παλιό νούμερο — ακριβώς αυτό που
 * θέλαμε να πάψει να συμβαίνει.
 */
export const dynamic = "force-dynamic";
export const revalidate = 0;

/**
 * Deduplicates recognition events by combining events with the same license plate,
 * same direction, and within a time window (60 seconds).
 * Keeps the most recent event from each group.
 */
function deduplicateEvents(events: any[]): any[] {
  if (events.length === 0) return [];
  
  // Sort by recognition time (most recent first)
  const sorted = [...events].sort((a, b) => {
    const timeA = new Date(a.recognitionTime).getTime();
    const timeB = new Date(b.recognitionTime).getTime();
    return timeB - timeA; // Descending
  });
  
  const deduplicated: any[] = [];
  const processed = new Set<string>();
  const TIME_WINDOW_MS = 10 * 1000; // Reduced to 10 seconds - only combine very close duplicates
  
  for (const event of sorted) {
    const eventId = event.id;
    if (processed.has(eventId)) continue;
    
    const plate = (event.licensePlate || "").trim().toUpperCase();
    const direction = event.direction || "UNKNOWN";
    const eventTime = new Date(event.recognitionTime).getTime();
    
    // Find all duplicates (same plate, same direction, within time window)
    const duplicates = sorted.filter((e) => {
      if (processed.has(e.id)) return false;
      const ePlate = (e.licensePlate || "").trim().toUpperCase();
      const eDirection = e.direction || "UNKNOWN";
      const eTime = new Date(e.recognitionTime).getTime();
      const timeDiff = Math.abs(eventTime - eTime);
      
      return (
        ePlate === plate &&
        eDirection === direction &&
        timeDiff <= TIME_WINDOW_MS
      );
    });
    
    // Mark all duplicates as processed
    duplicates.forEach((e) => processed.add(e.id));
    
    // Keep the most recent event (first in sorted array)
    const bestEvent = duplicates[0];
    deduplicated.push(bestEvent);
  }
  
  console.log(`[DASHBOARD] Deduplicated ${events.length} events to ${deduplicated.length} unique events`);
  
  return deduplicated;
}

export default async function DashboardPage() {
  const session = await auth();

  if (!session?.user) {
    redirect("/login");
  }

  const twoDaysAgoForQuery = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  const DASHBOARD_EVENTS_LIMIT = 2000;

  // Run stats and recent events in parallel for faster load
  const [stats, allRecentEventsFromDb] = await Promise.all([
    getDashboardStats(session.user.role),
    prisma.lprRecognitionEvent.findMany({
      where: { recognitionTime: { gte: twoDaysAgoForQuery } },
      orderBy: { recognitionTime: "desc" },
      take: DASHBOARD_EVENTS_LIMIT,
      include: {
        camera: { select: { name: true } },
      },
    }),
  ]);

  let recognitionEvents: any[] = [];
  let allRecentEvents: any[] = allRecentEventsFromDb;

  try {
    // Filter events with valid license plates: non-empty, at least 2 characters
    const validEvents = allRecentEvents.filter((event) => {
      const plate = event.licensePlate;
      const trimmed = plate && typeof plate === "string" ? plate.trim() : "";
      return trimmed.length >= 2;
    });
    recognitionEvents = validEvents;
  } catch (error) {
    console.error(`[DASHBOARD] ❌ Error processing recognition events:`, error);
  }

  const eventIds = recognitionEvents.map((e) => e.id);
  const now = new Date();

  // Run all secondary data fetches in parallel for faster dashboard load
  // Ένα φόρτωμα των ειδών, όχι δύο: το δεύτερο ερώτημα ζητούσε ακριβώς τα ίδια
  // 26.000 rows με ένα επιπλέον πεδίο. Με απομακρυσμένη βάση κάθε περιττό
  // ερώτημα κοστίζει δευτερόλεπτα.
  const [
    fetchedImages,
    { itemsWithCode, activeInst: activeInstWithLines },
    contractInfoMap,
    contractsWithPlatesCount,
  ] = await Promise.all([
    eventIds.length > 0
      ? prisma.lprImage.findMany({
          where: { eventType: "recognition", eventId: { in: eventIds } },
          select: { eventId: true, url: true, imageType: true },
          orderBy: { createdAt: "desc" },
        })
      : Promise.resolve([]),
    loadContractSource(),
    getContractInfoByPlate(),
    prisma.iNST.count({ where: { ...activeContractWhere(now), lines: { some: {} } } }),
  ]);

  type ImageRow = { eventId: string; url: string; imageType: string };
  const images: ImageRow[] = fetchedImages;

  // Group images by eventId and prioritize: PLATE_IMAGE > FULL_IMAGE > SNAPSHOT > others
  const imagesByEventId = new Map<string, ImageRow[]>();
  const imagePriority: Record<string, number> = {
    PLATE_IMAGE: 1,
    FULL_IMAGE: 2,
    SNAPSHOT: 3,
    EVIDENCE_IMAGE0: 4,
    EVIDENCE_IMAGE1: 5,
  };
  
  for (const image of images) {
    if (!imagesByEventId.has(image.eventId)) {
      imagesByEventId.set(image.eventId, []);
    }
    imagesByEventId.get(image.eventId)!.push(image);
  }
  
  // Sort images by priority for each event
  for (const [eventId, eventImages] of imagesByEventId.entries()) {
    eventImages.sort((a, b) => {
      const priorityA = imagePriority[a.imageType] || 999;
      const priorityB = imagePriority[b.imageType] || 999;
      return priorityA - priorityB;
    });
  }

  // Normalize plate for matching (same card: vehicle was IN, then OUT — stop counting, show total time)
  const norm = (p: string | null) => (p || "").trim().toUpperCase();
  // Περάσματα ανά πινακίδα, ώστε κάθε συμβάν να ψάχνει μόνο τα δικά του και όχι
  // ολόκληρη τη λίστα (έως 2.000 × 2.000 συγκρίσεις σε κάθε άνοιγμα).
  const passesByPlate = new Map<string, typeof recognitionEvents>();
  for (const e of recognitionEvents) {
    const plate = norm(e.licensePlate);
    const passes = passesByPlate.get(plate);
    if (passes) passes.push(e);
    else passesByPlate.set(plate, [e]);
  }
  // Calculate durations for IN/OUT pairs: when vehicle goes OUT, match to same plate's IN, stop counting, set total time
  const eventsWithDurations = recognitionEvents.map((event) => {
    let durationMinutes: number | null = null;
    const eventPlate = norm(event.licensePlate);
    if (eventPlate.length >= 2 && event.direction) {
      try {
        if (event.direction === "OUT") {
          // Vehicle going away: find the IN event for this plate (same card was counting time), compute total
          const matchingInEvent = (passesByPlate.get(eventPlate) ?? [])
            .filter((e) =>
              e.direction === "IN" &&
              new Date(e.recognitionTime).getTime() < new Date(event.recognitionTime).getTime()
            )
            .sort((a, b) =>
              new Date(b.recognitionTime).getTime() - new Date(a.recognitionTime).getTime()
            )[0];
          if (matchingInEvent) {
            const durationMs = new Date(event.recognitionTime).getTime() - new Date(matchingInEvent.recognitionTime).getTime();
            durationMinutes = Math.round(durationMs / (1000 * 60));
          }
        } else if (event.direction === "IN") {
          const matchingOutEvent = (passesByPlate.get(eventPlate) ?? [])
            .filter((e) =>
              e.direction === "OUT" &&
              new Date(e.recognitionTime).getTime() > new Date(event.recognitionTime).getTime()
            )
            .sort((a, b) =>
              new Date(a.recognitionTime).getTime() - new Date(b.recognitionTime).getTime()
            )[0];
          if (matchingOutEvent) {
            const durationMs = new Date(matchingOutEvent.recognitionTime).getTime() - new Date(event.recognitionTime).getTime();
            durationMinutes = Math.round(durationMs / (1000 * 60));
          }
        }
      } catch (error) {
        console.error(`[DASHBOARD] Error calculating duration for event ${event.id}:`, error);
      }
    }
    return {
      ...event,
      images: imagesByEventId.get(event.id) || [],
      durationMinutes,
    };
  });

  // Only show events from the last 2 days
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  const lastTwoDays = eventsWithDurations.filter(
    (e) => new Date(e.recognitionTime) >= twoDaysAgo
  );
  // Build plate -> events (valid plate >= 2 chars) for cars-inside count and IN-only card filter
  const plateToEvents = new Map<string, typeof lastTwoDays>();
  for (const e of lastTwoDays) {
    const plate = (e.licensePlate || "").trim().toUpperCase();
    if (plate.length < 2) continue;
    if (!plateToEvents.has(plate)) plateToEvents.set(plate, []);
    plateToEvents.get(plate)!.push(e);
  }
  // Πινακίδες για τις οποίες ΞΕΡΟΥΜΕ πότε μπήκε το όχημα — το σήμα «χωρίς
  // είσοδο» πρέπει να εμφανίζεται μόνο όταν όντως δεν ξέρουμε.
  //
  // Δεν αρκούν τα συμβάντα καμερών: η απογραφή ξεκινά από το ψηφιακό
  // πελατολόγιο, οπότε ένα όχημα μπορεί να είναι νόμιμα μέσα χωρίς να έχει
  // περάσει ποτέ IN από τις κάμερές μας. Μετά από μηδενισμό αυτό ισχύει για
  // ΟΛΑ τα οχήματα, και κάθε έξοδος φαινόταν ορφανή.
  const platesWithIn = new Set<string>(
    [...plateToEvents.entries()]
      .filter(([, evs]) => evs.some((e) => e.direction === "IN"))
      .map(([plate]) => plate)
  );
  const [insideNow, closedStays] = await Promise.all([
    prisma.parkingInventory.findMany({ select: { plate: true } }),
    prisma.parkingStay.findMany({
      where: { exitedAt: { gte: new Date(Date.now() - 48 * 3600 * 1000) } },
      select: { plate: true },
    }),
  ]);
  // Πόσα είναι μέσα — από την απογραφή, την ίδια που διαβάζουν το βιβλίο
  // πόρτας, το ψηφιακό πελατολόγιο και ο τζίρος.
  const carsInsideNow = insideNow.length;

  for (const row of insideNow) platesWithIn.add(row.plate);
  for (const row of closedStays) platesWithIn.add(row.plate);

  // Ποιες πινακίδες υπάρχουν στο ψηφιακό πελατολόγιο του ERP.
  //
  // Αν ένα όχημα πέρασε από τις κάμερες αλλά δεν έχει εγγραφή εκεί, δεν θα
  // τιμολογηθεί ποτέ — και δεν έχει σημασία αν έχει συμβόλαιο ή όχι, η
  // καταγραφή λείπει και στις δύο περιπτώσεις. Αποτυχία της κλήσης ΔΕΝ ρίχνει
  // το dashboard: απλώς δεν εμφανίζεται το σήμα.
  let platesInErp: string[] = [];
  try {
    const nowWall = wallClockNow();
    const erpStays = await fetchErpStays(new Date(nowWall.getTime() - 2 * 24 * 3600 * 1000), nowWall);
    platesInErp = [...new Set(erpStays.map((s) => s.plate))];
  } catch (error) {
    console.error("[DASHBOARD] Το ψηφιακό πελατολόγιο δεν διαβάστηκε:", error);
  }

  // Deduplicate by license plate: keep only the most recent event per plate (valid plate >= 2 chars)
  const plateToLatest = new Map<string, (typeof lastTwoDays)[0]>();
  for (const event of lastTwoDays) {
    const plate = (event.licensePlate || "").trim().toUpperCase();
    if (plate.length < 2) continue;
    const existing = plateToLatest.get(plate);
    const eventTime = new Date(event.recognitionTime).getTime();
    if (!existing || new Date(existing.recognitionTime).getTime() < eventTime) {
      plateToLatest.set(plate, event);
    }
  }
  // One event per plate (latest); then exclude cars that left (OUT) on a past date — show only OUT from same date (today)
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const endOfToday = new Date();
  endOfToday.setHours(23, 59, 59, 999);
  const allLatest = Array.from(plateToLatest.values());
  const recentRecognitionEvents = allLatest
    .filter((event) => {
      const plate = (event.licensePlate || "").trim().toUpperCase();
      if (plate.length < 2) return false;
      const evs = plateToEvents.get(plate) ?? [];
      const sorted = [...evs].sort((a, b) => new Date(b.recognitionTime).getTime() - new Date(a.recognitionTime).getTime());
      const latest = sorted[0];
      const isStillInside =
        latest?.direction === "IN" &&
        !sorted.some((e) => e.direction === "OUT" && new Date(e.recognitionTime).getTime() > new Date(latest.recognitionTime).getTime());
      if (isStillInside) return true;
      // Left (OUT): only show if the OUT event is from today
      const t = new Date(event.recognitionTime).getTime();
      return t >= startOfToday.getTime() && t <= endOfToday.getTime();
    })
    .sort((a, b) => new Date(b.recognitionTime).getTime() - new Date(a.recognitionTime).getTime());

  // Plates registered in ITEMS (CODE = license plate) — from parallel fetch
  const platesInItems = new Set<string>();
  for (const item of itemsWithCode) {
    if (item.CODE && typeof item.CODE === "string") {
      const plate = item.CODE.trim().toUpperCase();
      if (plate.length > 0) platesInItems.add(plate);
    }
  }

  // Contract license plates: from parallel fetch (INST + ITEMS)
  const erpLicensePlates = new Set<string>();
  const mtrlSet = new Set<string>();
  for (const inst of activeInstWithLines) {
    for (const line of inst.lines) {
      if (line.MTRL && String(line.MTRL).trim() !== "") {
        const normalized = String(line.MTRL).replace(/^0+/, "") || String(line.MTRL);
        mtrlSet.add(normalized);
        mtrlSet.add(line.MTRL.trim());
      }
    }
  }
  for (const item of itemsWithCode) {
    if (!item.CODE || typeof item.CODE !== "string") continue;
    const normalizedMtrl = item.MTRL ? (String(item.MTRL).replace(/^0+/, "") || item.MTRL.trim()) : "";
    const inContract = (normalizedMtrl && mtrlSet.has(normalizedMtrl)) || (item.MTRL && mtrlSet.has(item.MTRL.trim()));
    if (inContract) {
      const plate = item.CODE.trim().toUpperCase();
      if (plate.length > 0) erpLicensePlates.add(plate);
    }
  }

  const contractInfoByPlate: Record<string, { num01: number; carsIn: number; rank: number | null; slotType?: "contract" | "visitor" }> = {};
  for (const [plate, info] of contractInfoMap.entries()) {
    contractInfoByPlate[plate] = { num01: info.num01, carsIn: info.carsIn, rank: info.rank, slotType: info.slotType };
  }

  const contractsWithPlates = contractsWithPlatesCount;

  const statsWithCarsInside = { ...stats, carsInsideNow, contractsWithPlates };

  console.log(`[DASHBOARD] Final: ${recentRecognitionEvents.length} events, cars inside now: ${carsInsideNow}`);

  return (
    <div className="space-y-4">
      <DeviationSummary />
      <DashboardClient 
      user={session.user} 
      stats={statsWithCarsInside} 
      recentEvents={recentRecognitionEvents}
      materialLicensePlates={erpLicensePlates}
      platesInItems={platesInItems}
      contractInfoByPlate={contractInfoByPlate}
      insidePlates={insideNow.map((r) => r.plate)}
        platesWithIn={Array.from(platesWithIn)}
        platesInErp={platesInErp}
      />
    </div>
  );
}

async function getDashboardStats(role: string) {
  // Calculate vehicle statistics from recognition events
  // Only count events with valid license plates
  // Πέντε COUNT πάνω στον ΙΔΙΟ πίνακα γίνονται ένα πέρασμα με conditional sums.
  // Με απομακρυσμένη βάση αυτό είναι 1 διαδρομή αντί για 5, και η MySQL σαρώνει
  // τον πίνακα μία φορά αντί για πέντε.
  const now = new Date();
  const walkInWindowStart = new Date(now);
  walkInWindowStart.setHours(6, 0, 0, 0);
  const walkInWindowEnd = new Date(now);
  walkInWindowEnd.setHours(23, 0, 0, 0);

  const [row] = await prisma.$queryRaw<
    {
      totalVehicles: bigint;
      totalIn: bigint;
      totalOut: bigint;
      contractsIn: bigint;
      walkIns: bigint;
    }[]
  >`
    SELECT
      COUNT(*) AS totalVehicles,
      SUM(direction = 'IN') AS totalIn,
      SUM(direction = 'OUT') AS totalOut,
      SUM(direction = 'IN' AND plate_type IN ('BLACK','WHITE')) AS contractsIn,
      SUM(
        direction = 'IN'
        AND plate_type = 'VISITOR'
        AND recognition_time >= ${walkInWindowStart}
        AND recognition_time <= ${walkInWindowEnd}
      ) AS walkIns
    FROM lpr_recognition_events
    WHERE license_plate IS NOT NULL AND license_plate <> ''
  `;

  const n = (v: bigint | number | null | undefined) => Number(v ?? 0);
  const totalVehicles = n(row?.totalVehicles);
  const totalIn = n(row?.totalIn);
  const totalOut = n(row?.totalOut);
  const contractsIn = n(row?.contractsIn);
  const walkIns = n(row?.walkIns);

  return {
    totalVehicles,
    totalIn,
    totalOut,
    contractsIn,
    walkIns,
  };
}











