// §5.3 deterministic seed data. Used only by the reset command (REQ-OP-04).
import type { DB } from "./db.js";
import { SCHEMA_SQL } from "./db.js";

export const SEED = {
  nonprofits: [
    { id: "np_cb", name: "Community Bridge" },
    { id: "np_hh", name: "Harbor Help" },
  ],
  staff: [
    { id: "cb_cw_ana", nonprofit_id: "np_cb", name: "Ana Alvarez", role: "case_worker", active: 1 },
    { id: "cb_pm_ben", nonprofit_id: "np_cb", name: "Ben Brooks", role: "program_manager", active: 1 },
    { id: "cb_fin_cara", nonprofit_id: "np_cb", name: "Cara Chen", role: "finance", active: 1 },
    { id: "cb_cw_inactive", nonprofit_id: "np_cb", name: "Ivan Inactive", role: "case_worker", active: 0 },
    { id: "hh_cw_dev", nonprofit_id: "np_hh", name: "Dev Desai", role: "case_worker", active: 1 },
    { id: "hh_pm_eli", nonprofit_id: "np_hh", name: "Eli Evans", role: "program_manager", active: 1 },
    { id: "hh_fin_fay", nonprofit_id: "np_hh", name: "Fay Fischer", role: "finance", active: 1 },
  ],
  participants: [
    { id: "cb_p_001", nonprofit_id: "np_cb", first_name: "Maria", last_name: "Lopez", active: 1 },
    { id: "cb_p_002", nonprofit_id: "np_cb", first_name: "James", last_name: "Okafor", active: 1 },
    { id: "cb_p_003", nonprofit_id: "np_cb", first_name: "Priya", last_name: "Raman", active: 0 },
    { id: "hh_p_001", nonprofit_id: "np_hh", first_name: "Tom", last_name: "Nguyen", active: 1 },
    { id: "hh_p_002", nonprofit_id: "np_hh", first_name: "Sara", last_name: "Kowalski", active: 1 },
  ],
  funds: [
    { id: "cb_f_rent", nonprofit_id: "np_cb", name: "Rent Relief Fund", allocation_cents: 1_000_000, active: 1 },
    { id: "cb_f_small", nonprofit_id: "np_cb", name: "Small Emergencies Fund", allocation_cents: 50_000, active: 1 },
    { id: "cb_f_closed", nonprofit_id: "np_cb", name: "Winter Utilities Fund (closed)", allocation_cents: 500_000, active: 0 },
    { id: "hh_f_general", nonprofit_id: "np_hh", name: "General Assistance Fund", allocation_cents: 800_000, active: 1 },
  ],
} as const;

const DROP_SQL = `
DROP TABLE IF EXISTS idempotency_keys;
DROP TABLE IF EXISTS audit_events;
DROP TABLE IF EXISTS requests;
DROP TABLE IF EXISTS funds;
DROP TABLE IF EXISTS participants;
DROP TABLE IF EXISTS staff;
DROP TABLE IF EXISTS nonprofits;
`;

/** Drop everything, recreate the schema and load seed data, in one transaction. */
export function resetDatabase(db: DB): void {
  db.pragma("foreign_keys = OFF");
  db.transaction(() => {
    db.exec(DROP_SQL);
    db.exec(SCHEMA_SQL);
    const np = db.prepare("INSERT INTO nonprofits (id, name) VALUES (@id, @name)");
    const st = db.prepare("INSERT INTO staff (id, nonprofit_id, name, role, active) VALUES (@id, @nonprofit_id, @name, @role, @active)");
    const pa = db.prepare("INSERT INTO participants (id, nonprofit_id, first_name, last_name, active) VALUES (@id, @nonprofit_id, @first_name, @last_name, @active)");
    const fu = db.prepare("INSERT INTO funds (id, nonprofit_id, name, allocation_cents, active) VALUES (@id, @nonprofit_id, @name, @allocation_cents, @active)");
    SEED.nonprofits.forEach((r) => np.run(r));
    SEED.staff.forEach((r) => st.run(r));
    SEED.participants.forEach((r) => pa.run(r));
    SEED.funds.forEach((r) => fu.run(r));
  })();
  db.pragma("foreign_keys = ON");
}
