const db              = require('../config/db');
const { emitToRoom }  = require('../config/socket');
const { sendFCM }     = require('../config/firebase');
const { setRideStatus, clearRide } = require('./rideCache');

// Valid state transitions — any change not in this map is rejected
const TRANSITIONS = {
  searching:  ['requested'],
  requested:  ['matched', 'cancelled', 'no_driver'],
  matched:    ['arrived', 'cancelled'],
  arrived:    ['started', 'cancelled'],
  started:    ['completed'],
};

// FCM payloads per transition — [title, body, data.type, channelId?]
const FCM_MAP = {
  matched:   { customer: ['🚗 Driver Found!',            'Your driver is on the way — get your OTP ready!',      'ride_matched'] },
  arrived:   { customer: ['📍 Sppero Buddy Has Arrived!', 'Your Sppero Buddy has reached the pickup point — share the OTP to start the trip!', 'driver_arrived'] },
  started:   { customer: ['🚀 Trip Started!',            'Your ride is on the way. Safe journey!',                'trip_started'] },
  completed: {
    customer: ['🏁 Trip Complete!',   'Please pay and rate your driver!',  'trip_completed'],
    driver:   ['✅ Trip Complete!',   'Payment is on the way — please wait.',    'payment_pending', 'ride_requests'],
  },
  cancelled: {
    customer: ['🚫 Ride Cancelled', 'Your ride has been cancelled.',         'ride_cancelled'],
    driver:   ['🚫 Ride Cancelled', 'The ride has been cancelled.',         'ride_cancelled', 'ride_requests'],
  },
  no_driver: {
    customer: ['😔 No Driver Found', 'No driver is available right now — please try again shortly.', 'no_driver'],
  },
};

// Same transitions, parcel-flavored copy — picked instead of FCM_MAP when
// the ride's is_parcel is true, so notifications read "package"/"delivery
// partner" instead of leftover passenger-ride language.
const PARCEL_FCM_MAP = {
  matched:   { customer: ['📦 Delivery Partner Found!',    'Your delivery partner is on the way to collect your package — get your OTP ready!', 'ride_matched'] },
  arrived:   { customer: ['📍 Delivery Partner Has Arrived!', 'They\'ve reached the pickup point — share the OTP to hand over your package.', 'driver_arrived'] },
  started:   { customer: ['🚀 Package Picked Up!',         'Your package is on the way to the receiver.',           'trip_started'] },
  completed: {
    customer: ['📦 Delivered!',       'Please pay and rate your delivery partner!', 'trip_completed'],
    driver:   ['✅ Delivery Complete!', 'Payment is on the way — please wait.',      'payment_pending', 'ride_requests'],
  },
  cancelled: {
    customer: ['🚫 Delivery Cancelled', 'Your parcel delivery has been cancelled.', 'ride_cancelled'],
    driver:   ['🚫 Delivery Cancelled', 'The delivery has been cancelled.',        'ride_cancelled', 'ride_requests'],
  },
  no_driver: {
    customer: ['😔 No Delivery Partner Found', 'No one is available right now — please try again shortly.', 'no_driver'],
  },
};

/* Personal copy for the customer's ride notifications (7 Dec 2026).

   The fixed lines above ("Driver Found! Your driver is on the way — get your
   OTP ready!") told the customer nothing they could act on from the lock
   screen. These name the driver, the plate to look for, the PIN and the
   drop. Details are read in a separate, guarded query: if anything about it
   fails, the fixed copy above is sent instead — a notification must never be
   lost, and the ride transition itself never depends on this. */
const plateOf = (v) => String(v || '').toUpperCase().replace(/\s+/g, ' ').trim();
const shortPlace = (p) => String(p || '').split(',')[0].trim();
function personalCopy(status, d, isParcel) {
  if (!d) return null;
  const name  = String(d.driver_name || '').trim().split(/\s+/)[0] || '';
  const plate = plateOf(d.vehicle_no);
  const model = [d.vehicle_brand, d.vehicle_model].filter(Boolean).join(' ').trim();
  const pin   = d.start_otp ? String(d.start_otp) : '';
  const drop  = shortPlace(d.drop_location);
  const fare  = d.fare != null && !isNaN(Number(d.fare)) ? Math.round(Number(d.fare)) : null;
  const who   = name || (isParcel ? 'Your delivery partner' : 'Your Sppero Buddy');
  const car   = [model, plate].filter(Boolean).join(' · ');
  switch (status) {
    case 'matched':
      return [
        isParcel ? `📦 ${who} is coming for your package` : `🚗 ${who} is on the way`,
        [car, pin ? `PIN ${pin}` : ''].filter(Boolean).join(' · ') || (isParcel ? 'Keep your package ready.' : 'Head to your pickup point.'),
      ];
    case 'arrived':
      return [
        `📍 ${who} is at your pickup`,
        [plate ? `Look for ${plate}` : '', pin ? `Share PIN ${pin} to start` : ''].filter(Boolean).join(' · ') || 'Your ride is waiting at the pickup point.',
      ];
    case 'started':
      return [
        isParcel ? '🚀 Package picked up' : '🚀 Trip started',
        drop ? `On the way to ${drop} · Share your live trip from the app` : 'Share your live trip from the app.',
      ];
    case 'completed':
      return [
        isParcel ? `📦 Delivered${fare != null ? ` · ₹${fare}` : ''}` : `🏁 You've arrived${fare != null ? ` · ₹${fare}` : ''}`,
        name ? `Tap to pay and rate ${name}.` : 'Tap to pay and rate your trip.',
      ];
    default:
      return null;
  }
}
async function loadCopyDetails(rideId) {
  try {
    const r = await db.query(
      `SELECT r.start_otp, r.drop_location, r.fare, u.name AS driver_name,
              d.vehicle_no, d.vehicle_brand, d.vehicle_model
         FROM rides r
         LEFT JOIN users   u ON r.driver_id = u.id
         LEFT JOIN drivers d ON r.driver_id = d.id
        WHERE r.id = $1`, [rideId]);
    return r.rows[0] || null;
  } catch (_e) { return null; }
}

/**
 * Transition a ride to a new status.
 *
 * @param {number|string} rideId
 * @param {string}        newStatus
 * @param {object}        opts
 *   extraFields   — additional DB columns to update alongside `status`
 *   socketData    — extra fields merged into the socket emit payload
 *   custPhone     — override customer phone for FCM (avoids extra JOIN if caller already has it)
 *   drvPhone      — override driver phone for FCM
 *   skipFCM       — set true to suppress FCM (caller handles it themselves)
 * @returns {{ previousStatus: string }}
 */
async function transitionRide(rideId, newStatus, opts = {}) {
  const { extraFields = {}, socketData = {}, custPhone, drvPhone, skipFCM = false } = opts;

  // 1 — Fetch current status + party phones (used for FCM if not supplied)
  const rideRes = await db.query(
    `SELECT r.status, r.is_parcel, u_p.phone AS passenger_phone, u_d.phone AS driver_phone
     FROM rides r
     LEFT JOIN users u_p ON r.passenger_id = u_p.id
     LEFT JOIN users u_d ON r.driver_id    = u_d.id
     WHERE r.id = $1`,
    [rideId]
  );
  if (!rideRes.rows[0]) throw new Error(`Ride ${rideId} not found`);

  const current = rideRes.rows[0];
  const allowed = TRANSITIONS[current.status];
  if (!allowed || !allowed.includes(newStatus)) {
    throw new Error(`Invalid transition: ${current.status} → ${newStatus} (ride ${rideId})`);
  }

  const passengerPhone = custPhone  || current.passenger_phone;
  const driverPhone    = drvPhone   || current.driver_phone;

  // 2 — Build UPDATE statement — guards against concurrent transitions with WHERE status check
  const prevStatus = current.status;
  const setPairs = ['status = $2'];
  const values   = [rideId, newStatus];
  let   idx      = 3;
  for (const [col, val] of Object.entries(extraFields)) {
    setPairs.push(`${col} = $${idx++}`);
    values.push(val);
  }
  if (newStatus === 'completed') setPairs.push('completed_at = NOW()');
  if (newStatus === 'arrived')   setPairs.push('arrived_at = NOW()');
  values.push(prevStatus); // for WHERE clause
  const guardIdx = idx;

  const upd = await db.query(
    `UPDATE rides SET ${setPairs.join(', ')} WHERE id = $1 AND status = $${guardIdx} RETURNING id`,
    values
  );
  if (!upd.rows[0]) {
    // Another request already transitioned this ride — safe to ignore
    throw new Error(`Concurrent transition blocked: ride ${rideId} was no longer in '${prevStatus}'`);
  }

  // 3 — Redis cache
  if (['completed', 'cancelled', 'no_driver', 'payment_complete'].includes(newStatus)) {
    clearRide(rideId).catch(() => {});
  } else {
    setRideStatus(rideId, newStatus).catch(() => {});
  }

  // 4 — Socket
  emitToRoom('ride_' + rideId, 'rideUpdate', { rideId, status: newStatus, ...socketData });

  // 5 — FCM
  if (!skipFCM) {
    const fcm = (current.is_parcel ? PARCEL_FCM_MAP : FCM_MAP)[newStatus];
    if (fcm) {
      if (fcm.customer && passengerPhone) {
        const [fixedTitle, fixedBody, type] = fcm.customer;
        (async () => {
          let title = fixedTitle, body = fixedBody;
          if (['matched', 'arrived', 'started', 'completed'].includes(newStatus)) {
            const pc = personalCopy(newStatus, await loadCopyDetails(rideId), !!current.is_parcel);
            if (pc) [title, body] = pc;
          }
          /* tag: one notification per ride, updated in place — "Driver found"
             is replaced by "at your pickup", then "trip started", instead of
             a growing stack of stale cards in the shade. */
          await sendFCM(passengerPhone, title, body, { type, ride_id: String(rideId) },
            { role: 'customer', tag: `ride_${rideId}`, color: '#D81B60' });
        })().catch(() => {});
      }
      if (fcm.driver && driverPhone) {
        const [title, body, type, channelId = 'ride_requests'] = fcm.driver;
        sendFCM(driverPhone, title, body, { type, ride_id: String(rideId) }, { channelId, role: 'driver' }).catch(() => {});
      }
    }
  }

  return { previousStatus: current.status };
}

module.exports = { transitionRide, TRANSITIONS };
