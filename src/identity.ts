// REQ-SEC-01/02: identity comes only from trusted server config (CB_STAFF_ID)
// and is resolved against the staff table on every call.
import type { DB } from "./db.js";
import { AppError } from "./errors.js";

export type Role = "case_worker" | "program_manager" | "finance";

export interface Caller {
  staff_id: string;
  name: string;
  role: Role;
  nonprofit_id: string;
  nonprofit_name: string;
}

export function resolveCaller(db: DB, staffId: string | undefined): Caller {
  if (!staffId || staffId.trim() === "") {
    throw new AppError("UNAUTHENTICATED", "No staff identity configured. Set CB_STAFF_ID in the server's launch configuration.");
  }
  const row = db
    .prepare(
      `SELECT s.id AS staff_id, s.name, s.role, s.active, s.nonprofit_id, n.name AS nonprofit_name
         FROM staff s JOIN nonprofits n ON n.id = s.nonprofit_id
        WHERE s.id = ?`,
    )
    .get(staffId) as (Caller & { active: number }) | undefined;
  if (!row || row.active !== 1) {
    // Unknown and inactive are deliberately indistinguishable to the caller.
    throw new AppError("UNAUTHENTICATED", "Configured staff identity is unknown or inactive.");
  }
  const { active: _active, ...caller } = row;
  return caller;
}
