'use strict';
/**
 * Platform Health Monitor
 * Runs every 5 minutes, checks critical systems, sends FCM alert on state change.
 * Set ADMIN_ALERT_PHONE in Railway env to receive phone notifications.
 */

const db         = require('../config/db');
const { sendFCM } = require('../config/firebase');

const ADMIN_PHONE  = process.env.ADMIN_ALERT_PHONE || '';
const INTERVAL_MS  = 5 * 60 * 1000;   // 5 minutes
const INIT_DELAY   = 45 * 1000;        // wait 45s after server start before first check

// Track which checks are currently in a failed state (to avoid repeated alerts)
const failing = new Set();

// ─── Individual Checks ────────────────────────────────────────────────────────

/* DB kitni door hai - sarvar ke ANDAR se naapa hua.

   Bahar se naapna kaam nahi karta: mere apne network ka shor (+-150ms) usi
   dayre ka hai jis farak ko dhoondhna hai. Yahan container aur Postgres ke
   beech ka akela waqt milta hai.

   Ye ek hi baat batata hai aur roz batata rehta hai: agar kabhi DB door ho
   jaye (jaise sarvajanik proxy par chala jaye, jo hua tha), to ye line turant
   dikha degi. Naapa hua: sarvajanik raaste par ~180ms prati chakkar.

   Har 5 minute me ek baar, aur likhta SIRF tab hai jab 80ms se upar jaye (niji raasta 24-42ms
   naapa gaya 8 Dec 2026; 25ms ki hadd har chakkar par jhootha alarm deti thi) -
   theek chalne par log bharne ki koi wajah nahi. */
async function checkDatabase() {
  const t = Date.now();
  await db.query('SELECT 1');
  const ms = Date.now() - t;
  if (ms > 80) console.warn('[HEALTH] DB dheemi hai: ' + ms + 'ms ek chakkar');
  else console.log('[HEALTH] DB: ' + ms + 'ms');

  /* Redis bhi naapo - wahi sawal, wahi keemat.

     Postgres ke naapne par pata chala ki wo doosre region me hai (backend
     Singapore, Postgres California = 179ms prati chakkar). Redis usi project
     me hai aur OTP tatha ride ki haalat rakhta hai - yaani wo bhi har ride ke
     raaste me hai. Agar wo bhi door hua to ek doosra, abhi tak andekha tax
     chal raha hai.

     Apni koshish khud sambhalta hai: hisaab rakhne ki wajah se health check
     kabhi fail na ho. */
  try {
    const { redis } = require('../config/redis');
    const t2 = Date.now();
    await redis.set('health:ping', '1');
    await redis.get('health:ping');
    const rms = Math.round((Date.now() - t2) / 2);
    if (rms > 25) console.warn('[HEALTH] Redis dheemi hai: ' + rms + 'ms ek chakkar');
    else console.log('[HEALTH] Redis: ' + rms + 'ms');
  } catch (e) { console.warn('[HEALTH] Redis naapi nahi ja saki:', e.message); }
}

async function checkFareSettingsIntegrity() {
  const res = await db.query(
    `SELECT vehicle_type, base_fare, per_km_rate FROM fare_settings`
  );
  const rows = res.rows;

  // Required vehicle types must exist
  const required = ['bike', 'auto', 'car', 'car_7', 'eriksha'];
  const missing = required.filter(v => !rows.find(r => r.vehicle_type === v));
  if (missing.length > 0) throw new Error(`fare_settings rows missing: ${missing.join(', ')}`);

  // No NULL on financial columns
  const nulled = rows.filter(r => r.base_fare == null || r.per_km_rate == null);
  if (nulled.length > 0) throw new Error(`NULL fare values for: ${nulled.map(r => r.vehicle_type).join(', ')}`);
}

async function checkBikeFareCalculation() {
  const res = await db.query(`SELECT base_fare, per_km_rate FROM fare_settings WHERE vehicle_type='bike' LIMIT 1`);
  if (!res.rows[0]) throw new Error('bike row missing in fare_settings');
  const bf  = parseFloat(res.rows[0].base_fare);
  const pkr = parseFloat(res.rows[0].per_km_rate);
  if (isNaN(bf) || isNaN(pkr)) throw new Error(`bike has NaN fare values (base=${res.rows[0].base_fare}, per_km=${res.rows[0].per_km_rate})`);
  const fare = Math.round((bf + 3 * pkr));
  if (isNaN(fare) || fare <= 0) throw new Error(`bike fare calculation = ${fare} for 3km (should be > 0)`);
}

async function checkDriverUpiColumn() {
  await db.query('SELECT upi_id FROM drivers LIMIT 1');
}

async function checkStuckRides() {
  const res = await db.query(
    `SELECT COUNT(*) AS cnt FROM rides
     WHERE status IN ('matched','arrived')
       AND created_at < NOW() - INTERVAL '3 hours'`
  );
  const count = parseInt(res.rows[0].cnt);
  if (count > 3) throw new Error(`${count} rides stuck in matched/arrived for >3 hours`);
}

async function checkScheduledRidesNotStuck() {
  // The delayed BullMQ dispatch job has no retry -- if it fires during a
  // transient outage (e.g. a deploy mid-restart), the ride is stranded
  // forever with scheduled_rides.status stuck at 'pending' and no driver
  // ever gets matched. Rather than just alert, actively recover: re-run the
  // same dispatch logic now for anything still genuinely 'scheduled', and
  // clear the tracker row for anything that left that state some other way
  // (e.g. cancelled) without the row being updated to match.
  const stuck = await db.query(`
    SELECT sr.id AS sr_id, sr.ride_id, r.status AS ride_status,
           r.pickup_lat, r.pickup_lng, r.ride_type, u.phone AS passenger_phone
    FROM scheduled_rides sr
    JOIN rides r ON r.id::text = sr.ride_id
    LEFT JOIN users u ON u.id = r.passenger_id
    WHERE sr.status = 'pending'
      AND sr.scheduled_at < NOW() - INTERVAL '10 minutes'
      AND sr.scheduled_at > NOW() - INTERVAL '24 hours'
  `);

  for (const row of stuck.rows) {
    if (row.ride_status === 'scheduled') {
      console.warn(`[HEALTH] Auto-recovering stranded scheduled ride=${row.ride_id}`);
      const { dispatchScheduledRide } = require('../workers/rideWorker');
      await dispatchScheduledRide({
        ride_id: row.ride_id, scheduled_ride_id: row.sr_id,
        pickup_lat: row.pickup_lat, pickup_lng: row.pickup_lng,
        ride_type: row.ride_type, passenger_phone: row.passenger_phone,
      }).catch(e => console.error('[HEALTH] Auto-recovery failed:', e.message));
    } else if (row.ride_status === 'requested') {
      // A previous partial run already flipped the ride to 'requested' but may
      // have failed before the driver broadcast actually started -- re-queue
      // via assign-next, which itself is a no-op if a broadcast is already
      // in-flight (checked against assignment_expires_at).
      console.warn(`[HEALTH] Re-queuing broadcast for stranded requested ride=${row.ride_id}`);
      const { rideQueue } = require('../workers/rideWorker');
      await rideQueue.add('ride-assignment', {
        type: 'assign-next', rideId: row.ride_id,
        pickupLat: row.pickup_lat, pickupLng: row.pickup_lng, rideType: row.ride_type,
      }).catch(() => {});
      await db.query(`UPDATE scheduled_rides SET status='dispatched', updated_at=NOW() WHERE id=$1`, [row.sr_id]).catch(() => {});
    } else {
      await db.query(
        `UPDATE scheduled_rides SET status='failed', failed_reason='Reconciled: ride left scheduled state without tracker update', updated_at=NOW() WHERE id=$1`,
        [row.sr_id]
      ).catch(() => {});
    }
  }

  const res = await db.query(
    `SELECT COUNT(*) AS cnt FROM scheduled_rides
     WHERE status = 'pending'
       AND scheduled_at < NOW() - INTERVAL '10 minutes'
       AND scheduled_at > NOW() - INTERVAL '24 hours'`
  );
  const count = parseInt(res.rows[0].cnt);
  if (count > 0) throw new Error(`${count} scheduled rides missed dispatch window (past due, no ride_id)`);
}

async function checkRequestedRidesNotStuck() {
  // The radius-broadcast chain schedules its next step either via a raw
  // setTimeout (not durable across a deploy/restart) or via a BullMQ delayed
  // job (already known to silently drop on this Railway single-instance
  // setup — see comments in rideWorker.js). If either link in that chain is
  // lost, a ride sits in 'requested' forever with no further escalation and
  // no way for the customer to ever see "no driver found" — the exact same
  // class of problem checkScheduledRidesNotStuck already recovers from for
  // scheduled rides, just for the live real-time broadcast instead.
  const stuck = await db.query(`
    SELECT id, pickup_lat, pickup_lng, ride_type
    FROM rides
    WHERE status = 'requested' AND driver_id IS NULL
      AND (assignment_expires_at IS NULL OR assignment_expires_at < NOW() - INTERVAL '2 minutes')
      AND created_at < NOW() - INTERVAL '15 minutes'
      AND created_at > NOW() - INTERVAL '24 hours'
  `);

  for (const row of stuck.rows) {
    console.warn(`[HEALTH] Re-queuing stranded broadcast for ride=${row.id}`);
    const { rideQueue } = require('../workers/rideWorker');
    await rideQueue.add('ride-assignment', {
      type: 'assign-next', rideId: row.id,
      pickupLat: row.pickup_lat, pickupLng: row.pickup_lng, rideType: row.ride_type,
    }).catch(() => {});
  }

  if (stuck.rows.length > 0) throw new Error(`${stuck.rows.length} ride(s) stranded in 'requested' with no active broadcast window — re-queued`);
}

async function checkBatchOffersNotStuck() {
  // 'batch_offered' parcels are released only by an in-process setTimeout in
  // broadcastBatchOffer, which dies on restart — and the status is invisible
  // to every other query here (driver available-rides, customer active-ride,
  // stale-ride crons, and checkRequestedRidesNotStuck above, which filters on
  // status='requested'). Without this, a restart mid-offer strands a paid
  // parcel forever with no driver able to see it.
  const { recoverStrandedBatchOffers } = require('./parcelBatching');
  const recovered = await recoverStrandedBatchOffers();
  if (recovered > 0) throw new Error(`${recovered} parcel batch offer(s) stranded in 'batch_offered' — released back to normal dispatch`);
}

// ─── Alert Helpers ────────────────────────────────────────────────────────────

function alert(title, body, data = {}) {
  if (!ADMIN_PHONE) return;
  sendFCM(ADMIN_PHONE, title, body, { type: 'health_alert', ...data }, {}).catch(() => {});
}

// ─── Main Run Loop ────────────────────────────────────────────────────────────

const CHECKS = [
  { id: 'db',             label: 'Database Connection',         fn: checkDatabase },
  { id: 'fare_integrity', label: 'Fare Settings (NULL check)',  fn: checkFareSettingsIntegrity },
  { id: 'fare_calc',      label: 'Bike Fare Calculation',       fn: checkBikeFareCalculation },
  { id: 'upi_column',     label: 'Driver UPI Column',           fn: checkDriverUpiColumn },
  { id: 'stuck_rides',    label: 'Stuck Rides',                 fn: checkStuckRides },
  { id: 'requested_stuck', label: 'Stranded Broadcast Recovery', fn: checkRequestedRidesNotStuck },
  { id: 'batch_stuck',    label: 'Stranded Parcel Batch Offers', fn: checkBatchOffersNotStuck },
  { id: 'scheduled',      label: 'Scheduled Ride Dispatch',     fn: checkScheduledRidesNotStuck },
];

async function runAllChecks() {
  const newFailures  = [];
  const newRecovered = [];

  for (const check of CHECKS) {
    try {
      await check.fn();
      if (failing.has(check.id)) {
        failing.delete(check.id);
        newRecovered.push(check.label);
      }
    } catch (err) {
      if (!failing.has(check.id)) {
        failing.add(check.id);
        newFailures.push({ label: check.label, error: err.message });
        console.error(`[HEALTH ❌] ${check.label}: ${err.message}`);
      }
    }
  }

  if (newFailures.length > 0) {
    const lines = newFailures.map(f => `❌ ${f.label}\n   ${f.error}`).join('\n');
    alert('🚨 Sppero Platform Issue', lines);
    console.error('[HEALTH] New failures:', newFailures.map(f => f.label));
  }

  if (newRecovered.length > 0) {
    alert('✅ Sppero Platform Recovered', `Back online:\n${newRecovered.map(l => `✅ ${l}`).join('\n')}`);
    console.log('[HEALTH] Recovered:', newRecovered);
  }

  if (newFailures.length === 0 && newRecovered.length === 0) {
    console.log(`[HEALTH ✅] All ${CHECKS.length} checks passed — ${new Date().toISOString()}`);
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Returns current status of all checks (for /api/health endpoint)
 */
async function getStatus() {
  const results = [];
  for (const check of CHECKS) {
    try {
      await check.fn();
      results.push({ id: check.id, label: check.label, status: 'ok' });
    } catch (err) {
      results.push({ id: check.id, label: check.label, status: 'fail', error: err.message });
    }
  }
  return results;
}

function start() {
  if (!ADMIN_PHONE) {
    console.warn('[HEALTH] ADMIN_ALERT_PHONE env var not set — FCM alerts disabled. Set it in Railway to receive phone notifications.');
  }
  console.log(`[HEALTH] Monitor starting — first check in ${INIT_DELAY / 1000}s, then every ${INTERVAL_MS / 60000} min`);
  setTimeout(() => {
    runAllChecks().catch(e => console.error('[HEALTH] Unexpected error:', e.message));
    setInterval(() => {
      runAllChecks().catch(e => console.error('[HEALTH] Unexpected error:', e.message));
    }, INTERVAL_MS);
  }, INIT_DELAY);
}

module.exports = { start, getStatus, runAllChecks };
