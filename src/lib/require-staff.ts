import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";

const STAFF_ROLES = ["ADMIN", "MANAGER", "EMPLOYEE"];

/**
 * Έλεγχος για API που δείχνουν στοιχεία όλων των πελατών.
 * Επιστρέφει απάντηση σφάλματος, ή null όταν ο χρήστης έχει έναν από τους ρόλους.
 */
export async function denyUnlessStaff(roles: string[] = STAFF_ROLES): Promise<NextResponse | null> {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }
  if (!roles.includes(String(session.user.role))) {
    return NextResponse.json({ success: false, error: "Forbidden" }, { status: 403 });
  }
  return null;
}
