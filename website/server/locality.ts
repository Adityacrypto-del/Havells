import { db } from './db.ts';

export interface Center {
  id: number;
  name: string;
  city: string;
  state: string;
  phone: string;
  pincodes: string;
}

export type Match = 'pincode' | 'area' | 'city';

const pins = (c: Center) => c.pincodes.split(',').map(p => p.trim()).filter(Boolean);

/**
 * Pick the service centre responsible for a customer's location.
 * 1. a centre that lists the exact PIN code
 * 2. same postal sorting district (first 3 digits), nearest PIN numerically
 * 3. same city
 * Otherwise null: the incident goes to the central Havells queue.
 */
export function assignCenter(pincode: string, city: string): { center: Center; match: Match } | null {
  const centers = db.prepare('SELECT * FROM service_centers').all() as unknown as Center[];

  const exact = centers.find(c => pins(c).includes(pincode));
  if (exact) return { center: exact, match: 'pincode' };

  const prefix = pincode.slice(0, 3);
  let best: { center: Center; d: number } | null = null;
  for (const c of centers) {
    for (const p of pins(c)) {
      if (p.slice(0, 3) !== prefix) continue;
      const d = Math.abs(Number(p) - Number(pincode));
      if (!best || d < best.d) best = { center: c, d };
    }
  }
  if (best) return { center: best.center, match: 'area' };

  const sameCity = centers.find(c => c.city.trim().toLowerCase() === city.trim().toLowerCase());
  if (sameCity) return { center: sameCity, match: 'city' };

  return null;
}

/** Re-run assignment for customers in the central queue after a new centre registers. */
export function reassignUnassigned() {
  const rows = db
    .prepare('SELECT user_id, pincode, city FROM customer_profiles WHERE assigned_center_id IS NULL')
    .all() as { user_id: number; pincode: string; city: string }[];
  for (const r of rows) {
    const a = assignCenter(r.pincode, r.city);
    if (!a) continue;
    db.prepare('UPDATE customer_profiles SET assigned_center_id = ?, assignment_match = ? WHERE user_id = ?').run(a.center.id, a.match, r.user_id);
    db.prepare("UPDATE incidents SET center_id = ? WHERE customer_id = ? AND center_id IS NULL AND status != 'resolved'").run(a.center.id, r.user_id);
  }
}
