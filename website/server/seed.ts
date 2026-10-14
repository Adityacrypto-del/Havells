/**
 * Demo data so you can log in straight away. Clearly labelled demo, not real Havells centres.
 *   node server/seed.ts
 */
import { db } from './db.ts';
import { hashPassword } from './auth.ts';
import { assignCenter } from './locality.ts';

const DEMO_PASSWORD = 'demo-pass-123';

const centers = [
  { name: 'DEMO Service Centre – Connaught Place', city: 'New Delhi', state: 'Delhi', phone: '+911100000001', pincodes: '110001,110002,110003,110005' },
  { name: 'DEMO Service Centre – Andheri', city: 'Mumbai', state: 'Maharashtra', phone: '+912200000001', pincodes: '400053,400058,400069' },
];

for (const c of centers) {
  db.prepare('INSERT OR IGNORE INTO service_centers (name, city, state, phone, pincodes) VALUES (?, ?, ?, ?, ?)').run(c.name, c.city, c.state, c.phone, c.pincodes);
}
const delhi = db.prepare('SELECT id FROM service_centers WHERE name = ?').get(centers[0].name) as { id: number };

const hash = await hashPassword(DEMO_PASSWORD);
db.prepare("INSERT OR IGNORE INTO users (role, name, email, phone, password_hash, center_id) VALUES ('service', 'Demo Technician', 'service@demo.local', '+911100000002', ?, ?)").run(hash, delhi.id);

const existing = db.prepare("SELECT id FROM users WHERE email = 'customer@demo.local'").get() as { id: number } | undefined;
if (!existing) {
  const id = Number(
    db.prepare("INSERT INTO users (role, name, email, phone, password_hash) VALUES ('customer', 'Demo Customer', 'customer@demo.local', '+919999999999', ?)").run(hash).lastInsertRowid,
  );
  const a = assignCenter('110001', 'New Delhi');
  db.prepare(
    `INSERT INTO customer_profiles (user_id, address, city, state, pincode, device_serial, consent_calls, assigned_center_id, assignment_match)
     VALUES (?, '12 Demo Lane, Connaught Place', 'New Delhi', 'Delhi', '110001', 'DEMO-BLDC-0001', 0, ?, ?)`,
  ).run(id, a?.center.id ?? null, a?.match ?? null);
}

console.log(`Seeded demo data.
  Customer:     customer@demo.local / ${DEMO_PASSWORD}  (PIN 110001 → DEMO Connaught Place centre)
  Service team: service@demo.local  / ${DEMO_PASSWORD}
  Automated calls are OFF for the demo customer: set your own phone in the dashboard before turning them on.`);
