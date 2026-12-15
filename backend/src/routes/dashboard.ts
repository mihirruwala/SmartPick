import { Router, Request, Response, NextFunction } from 'express';
import { pool } from '../db';
import { requireOperator } from '../middleware/auth';

const router = Router();
const asyncRoute = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => { void fn(req, res).catch(next); };
router.use(requireOperator);

/** Calendar-day boundaries ("today") use this zone. Override with APP_TIMEZONE (IANA name). */
const zone = () => {
  const z = process.env.APP_TIMEZONE || 'Asia/Kolkata';
  try { new Intl.DateTimeFormat('en', { timeZone: z }); return z; } catch { return 'UTC'; }
};
/** The locker counts as online if the ESP32 polled within this many seconds (it polls every 1–2 s). */
const offlineAfter = () => { const n = Number(process.env.LOCKER_OFFLINE_AFTER_SECONDS); return Number.isInteger(n) && n >= 5 && n <= 600 ? n : 15; };
/** A stored parcel is "overdue" after this many days uncollected. Override with PICKUP_OVERDUE_DAYS. */
const overdueDays = () => { const n = Number(process.env.PICKUP_OVERDUE_DAYS); return Number.isInteger(n) && n > 0 && n <= 60 ? n : 3; };

// GET /api/dashboard — every figure is computed from the database at request time.
//   registeredToday   parcels whose created_at falls on today's date in APP_TIMEZONE
//   collectedToday    parcels whose collected_at falls on today's date in APP_TIMEZONE
//   awaitingStorage   parcels in REGISTERED (not yet placed in a compartment)
//   awaitingPickup    parcels in STORED
//   overdue           STORED parcels whose stored_at is older than PICKUP_OVERDUE_DAYS days
//   compartments      EMPTY in an ACTIVE slot = available; OCCUPIED = occupied; anything else = out of service
//   locker            online = last_seen_at within LOCKER_OFFLINE_AFTER_SECONDS (default 15); the stored
//                     device_status is not used because nothing ever sets it back to OFFLINE
//   recent            the 10 latest events: registrations (parcels.created_at) and activity_logs
//                     PARCEL_STORED / PARCEL_REMOVED entries
router.get('/', asyncRoute(async (_req, res) => {
  const tz = zone(), days = overdueDays();
  const [counts, comps, recent, locker] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE (created_at AT TIME ZONE $1)::date = (NOW() AT TIME ZONE $1)::date)::int AS registered_today,
         COUNT(*) FILTER (WHERE parcel_status = 'COLLECTED' AND (collected_at AT TIME ZONE $1)::date = (NOW() AT TIME ZONE $1)::date)::int AS collected_today,
         COUNT(*) FILTER (WHERE parcel_status = 'REGISTERED')::int AS awaiting_storage,
         COUNT(*) FILTER (WHERE parcel_status = 'STORED')::int AS awaiting_pickup,
         COUNT(*) FILTER (WHERE parcel_status = 'STORED' AND stored_at < NOW() - make_interval(days => $2))::int AS overdue
       FROM parcels`, [tz, days]),
    pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE c.occupancy_status = 'EMPTY' AND s.slot_status = 'ACTIVE')::int AS available,
         COUNT(*) FILTER (WHERE c.occupancy_status = 'OCCUPIED')::int AS occupied,
         COUNT(*)::int AS total
       FROM compartments c JOIN slots s USING (slot_id)`),
    pool.query(
      `SELECT * FROM (
         SELECT p.created_at AS at, 'REGISTERED' AS kind, p.tracking_id, st.registration_no, NULL::int AS slot_no, NULL::int AS compartment_no, NULL::text AS source
           FROM parcels p JOIN students st USING (student_id)
         UNION ALL
         SELECT a.created_at, CASE a.event_type::text WHEN 'PARCEL_STORED' THEN 'STORED' ELSE 'COLLECTED' END, p.tracking_id, st.registration_no,
                s.slot_no, c.compartment_no, CASE WHEN a.details->>'source' = 'operator' THEN 'operator' WHEN a.device_id IS NOT NULL THEN 'locker sensor' END
           FROM activity_logs a JOIN parcels p USING (parcel_id) JOIN students st ON st.student_id = p.student_id
           LEFT JOIN compartments c ON c.compartment_id = a.compartment_id LEFT JOIN slots s ON s.slot_id = c.slot_id
          WHERE a.event_type::text IN ('PARCEL_STORED', 'PARCEL_REMOVED')
       ) e ORDER BY at DESC LIMIT 10`),
    pool.query(
      `SELECT d.last_seen_at, (d.last_seen_at > NOW() - make_interval(secs => $1)) AS online,
              (SELECT COUNT(*)::int FROM hardware_commands h WHERE h.device_id = d.device_id AND h.command_status IN ('PENDING', 'ACKNOWLEDGED')) AS open_commands
         FROM hardware_devices d ORDER BY d.created_at LIMIT 1`, [offlineAfter()]),
  ]);
  const l = locker.rows[0];
  const c = comps.rows[0];
  res.json({
    timezone: tz, overdueAfterDays: days, generatedAt: new Date().toISOString(),
    parcels: {
      registeredToday: counts.rows[0].registered_today, collectedToday: counts.rows[0].collected_today,
      awaitingStorage: counts.rows[0].awaiting_storage, awaitingPickup: counts.rows[0].awaiting_pickup, overdue: counts.rows[0].overdue,
    },
    compartments: { available: c.available, occupied: c.occupied, outOfService: c.total - c.available - c.occupied, total: c.total },
    locker: l ? { configured: true, online: l.online === true, lastSeenAt: l.last_seen_at, openCommands: l.open_commands, offlineAfterSeconds: offlineAfter() } : { configured: false, online: false, lastSeenAt: null, openCommands: 0, offlineAfterSeconds: offlineAfter() },
    recent: recent.rows.map(r => ({ at: r.at, kind: r.kind, trackingId: r.tracking_id, registrationNo: r.registration_no, slotNo: r.slot_no, compartmentNo: r.compartment_no, source: r.source })),
  });
}));

export default router;
