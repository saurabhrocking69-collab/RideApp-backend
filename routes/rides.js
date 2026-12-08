const express = require('express');
const router = express.Router();
const userAuth = require('../middleware/userAuth');
const ownPhone = require('../middleware/ownPhone');
const { rideParty, extParty } = require('../middleware/rideParty');

/* Pehra likha hua hai, par abhi band - aur ye jaan-boojh kar hai.

   Purane app build me ye call bina token jaati hain. Pehra chaalu karte hi
   har wo phone usi ghadi tut jayega jispar naya build nahi pahuncha. Isliye
   kram: pehle app token bhejna shuru karein (ho chuka), phir wo build logon
   tak pahunche, TAB ye switch.

   Switch env var hai, code nahi, kyoki us din sirf ek variable badalna hai -
   dobara deploy karke naya khatra mol nahi lena. Railway par:
       RIDES_AUTH_ENFORCE = true

   Band hone par boot par saaf likha jaata hai, warna "laga diya tha" maan
   kar mahino baad pata chalta hai ki laga hi nahi tha. */
const ENFORCE = String(process.env.RIDES_AUTH_ENFORCE || '').trim().toLowerCase() === 'true';
const openDoor = (_req, _res, next) => next();
const gUser = ENFORCE ? userAuth : openDoor;
const gOwn  = (f) => (ENFORCE ? ownPhone(f)   : openDoor);
const gRide = (f) => (ENFORCE ? rideParty(f)  : openDoor);
const gExt  = (f) => (ENFORCE ? extParty(f)   : openDoor);
console.log(ENFORCE
  ? '[rides] auth pehra CHAALU - 30 endpoint token maangte hain'
  : '[rides] auth pehra BAND hai (RIDES_AUTH_ENFORCE!=true) - 30 endpoint abhi khule hain');
const { resolvePromoDiscount } = require('./promo');
const db = require('../config/db');
const { sendFCM } = require('../config/firebase');
const { emitToRoom, getIO } = require('../config/socket');
const { assignRideToNextDriver, activateQueuedRide, rideQueue } = require('../workers/rideWorker');
const { driverLocations } = require('../services/matching');
const { maskPhone } = require('../services/phone');
const { haversineKm, VEHICLE_UPGRADES } = require('../services/matching');
const { directFavouriteRideIds } = require('./favourites');
const { transitionRide } = require('../services/rideStateMachine');
const { getRideStatus, getDriverLoc, setRideStatus, setRideData, getRideData, clearRide: clearRideCache } = require('../services/rideCache');
const { creditPeakBonusIfApplicable } = require('./bonus');
const { maybeGrantReferralReward } = require('./referral');
const { accruePartnerEarnings } = require('./partner');
const { getSurgeMultiplier } = require('../services/locationIntelligence');
const { calculateFare, getISTHour } = require('../services/pricing');
const { useSubscriptionIfActive } = require('../services/subscription');
const { requiresAdvance, advanceForFare, verifyAdvancePayment, refundToWallet, logDriverTxn } = require('../services/advance');
const { isGreen, co2SavedGrams, co2Equivalent, greenFactors } = require('../services/green');
const { shortRideId } = require('../services/rideId');
const { recordSuccessfulPickup, recordSuccessfulDrop, landmarkFor } = require('../services/pickupPoints');

function emitRideUpdate(rideId, data) {
  emitToRoom('ride_' + rideId, 'rideUpdate', { rideId, ...data });
}

// Ensure arrived_at column exists (idempotent)
db.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS arrived_at TIMESTAMP').catch(() => {});
// Customer-chosen route (bike "fastest vs shortest" feature). Polyline is the
// encoded Google route the fare was priced on; the driver app draws it so the
// driver navigates the exact path the customer paid for.
db.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS route_polyline TEXT').catch(() => {});
db.query("ALTER TABLE rides ADD COLUMN IF NOT EXISTS route_type VARCHAR(20)").catch(() => {});
// Dynamic ETA correction columns + table
db.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS driver_matched_at TIMESTAMP').catch(() => {});
db.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS eta_estimate_min SMALLINT').catch(() => {});
// Upfront fare (8 Dec 2026): the trip time the fare was priced on, and whether
// the night rate applied at booking - so completion charges what was shown.
db.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS est_duration_min NUMERIC').catch(() => {});
db.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS booked_is_night BOOLEAN').catch(() => {});

/* Distance/time the app sends are only trusted within what the map allows.
   Road distance is never shorter than the straight line between pickup and
   drop, and is rarely more than ~3x it. Outside that band (an old app, a
   broken route, or a tampered request) fall back to straight line x 1.35, the
   usual city road factor. Duration is kept between 0.6 (100 km/h) and 8 min per km. */
function saneTrip(distRaw, durRaw, pLat, pLng, dLat, dLng) {
  let dist = parseFloat(distRaw) || 0;
  const ok = [pLat, pLng, dLat, dLng].every(v => v != null && v !== '' && !isNaN(parseFloat(v)));
  if (ok) {
    const crow = haversineKm(parseFloat(pLat), parseFloat(pLng), parseFloat(dLat), parseFloat(dLng));
    if (!(dist >= crow * 0.95 && dist <= crow * 3 + 2)) dist = Math.round(crow * 1.35 * 100) / 100;
  }
  if (!(dist > 0)) dist = 5;
  let dur = parseFloat(durRaw);
  if (!(dur > 0)) dur = (dist / 20) * 60;
  dur = Math.min(Math.max(dur, dist * 0.6), dist * 8 + 10);
  return { dist, dur };
}

/* Upfront fare. The customer is charged what the booking screen showed
   (plus any surge they agreed to). The one exception: if the trip runs much
   longer than the time it was priced on (jam, detour the customer asked
   for), the minutes beyond a 15-minute grace are added at the per-minute
   rate - never more than half the booked fare. Night rate is the one that
   applied at booking. Old rides with no stored estimate keep the booked fare. */
const OVERTIME_GRACE_MIN = 15;
function upfrontFinalFare(ride, fsTimeRate, fsNightMult, actualDurMin) {
  const fare = parseFloat(ride.fare) || 0;
  const booked = ride.base_fare != null ? parseFloat(ride.base_fare) : fare;   // before surge
  const surgeExtra = Math.max(0, fare - booked);
  let extra = 0;
  const est = ride.est_duration_min != null ? parseFloat(ride.est_duration_min) : null;
  if (est != null && actualDurMin != null) {
    const over = actualDurMin - est - OVERTIME_GRACE_MIN;
    if (over > 0) {
      const mult = ride.booked_is_night ? (parseFloat(fsNightMult) || 1) : 1;
      extra = Math.min(Math.round(over * (parseFloat(fsTimeRate) || 0) * mult), Math.round(booked * 0.5));
    }
  }
  return { fare: Math.round(booked + surgeExtra + extra), overtime_extra: extra, surge_extra: surgeExtra };
}
// "Book for someone else" — who's physically riding, if not the account
// holder. Null means the account holder is riding themselves. The account
// holder (passenger_id) stays the source of truth for payment/refunds/OTP;
// these columns only override what's shown/called by the DRIVER.
db.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS rider_name VARCHAR(100)').catch(() => {});
db.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS rider_phone VARCHAR(15)').catch(() => {});
// Parcel delivery — package metadata + a second (delivery-side) OTP.
// Deliberately NOT reusing rider_name/rider_phone above for the receiver —
// those columns mean "who the driver picks up" everywhere else in this
// codebase (drivers.js aliases them straight into passenger_name in five
// separate queries). For a parcel the driver still picks up FROM the
// account holder (the sender) — the receiver is a different person at the
// OTHER end of the trip, so it gets its own columns.
db.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS is_parcel BOOLEAN DEFAULT FALSE').catch(() => {});
db.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS package_size VARCHAR(20)').catch(() => {});
db.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS package_note TEXT').catch(() => {});
db.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS cod_amount NUMERIC').catch(() => {});
db.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS delivery_otp VARCHAR(4)').catch(() => {});
db.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS delivery_confirmed_at TIMESTAMP').catch(() => {});
db.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS receiver_name VARCHAR(100)').catch(() => {});
db.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS receiver_phone VARCHAR(15)').catch(() => {});
// The commission debt at which a driver gets WARNED. Deliberately not a block:
// crossing it sends one notification asking them to clear it and saying an
// account can be suspended or blocked, and that decision is then a human one,
// taken by an admin from the panel. Nothing in this codebase has ever actually
// stopped a driver at this number — the driver app used to CLAIM it did, which
// was simply untrue and has been corrected.
const COMMISSION_WARN_LIMIT = 300;

// COD settlement — the driver collects cod_amount in cash from the receiver
// on the sender's behalf. pending_cod is a second debt bucket parallel to
// pending_commission (same ₹300+ warning, same Razorpay pay-flow in
// routes/payments.js) — kept separate so a driver's "Commission Due" number
// doesn't unexpectedly jump after a parcel and confuse them about why.
db.query('ALTER TABLE driver_wallet ADD COLUMN IF NOT EXISTS pending_cod NUMERIC(10,2) DEFAULT 0').catch(() => {});
// TEXT ref columns, not typed FKs — this codebase has mixed id types across
// tables in practice (see the ::text casts throughout drivers.js) and this
// table is an audit trail, not something ever joined query-critically.
db.query(`CREATE TABLE IF NOT EXISTS cod_settlements (
  id             SERIAL PRIMARY KEY,
  ride_id        TEXT NOT NULL,
  driver_id      TEXT NOT NULL,
  sender_user_id TEXT NOT NULL,
  amount         NUMERIC(10,2) NOT NULL,
  settled_at     TIMESTAMPTZ DEFAULT NOW()
)`).catch(() => {});
db.query(`CREATE TABLE IF NOT EXISTS eta_zone_corrections (
  geocell        VARCHAR(40) NOT NULL,
  vehicle_type   VARCHAR(30) NOT NULL,
  correction_factor NUMERIC(5,3) DEFAULT 1.0,
  sample_count   INT DEFAULT 0,
  updated_at     TIMESTAMP DEFAULT NOW(),
  PRIMARY KEY (geocell, vehicle_type)
)`).catch(() => {});

function _etaGeoCell(lat, lng) {
  const zLat = Math.round(parseFloat(lat) / 0.018) * 0.018;
  const zLng = Math.round(parseFloat(lng) / 0.018) * 0.018;
  return `${zLat.toFixed(3)}_${zLng.toFixed(3)}`;
}
const AVG_SPEED_KMH_ETA = { bike: 20, auto: 16, car: 22, car_7: 21, eriksha: 15, green_bike: 18, electric_auto: 16, luxury: 25, ultra_luxury: 25 };

async function addLoyaltyPoints(userId, points) {
  try {
    await db.query(
      'INSERT INTO customer_loyalty (user_id, total_points) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET total_points=customer_loyalty.total_points+$2, updated_at=NOW()',
      [userId, points]
    );
  } catch (_e) {}
}

// Cashback rules engine — runs after every completed payment
async function processCashback(userId, phone, rideId, fare, paymentMethod) {
  const earned = [];
  try {
    const today = new Date().toISOString().slice(0, 10);
    const rideCountRes = await db.query(
      `SELECT COUNT(*) FROM rides WHERE passenger_id=$1 AND status='completed' AND DATE(created_at AT TIME ZONE 'Asia/Kolkata')=$2`,
      [userId, today]
    );
    const rideCount = parseInt(rideCountRes.rows[0].count);

    async function tryCashback(ruleType, amount, desc) {
      const cbClient = await db.connect();
      try {
        await cbClient.query('BEGIN');
        const g = await cbClient.query(
          `INSERT INTO cashback_events (user_id, ride_id, rule_type, amount) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`,
          [userId, rideId, ruleType, amount]
        );
        if (!g.rows[0]) { await cbClient.query('ROLLBACK'); return; } // duplicate guard
        await cbClient.query(`INSERT INTO customer_wallet (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`, [userId]);
        await cbClient.query(`UPDATE customer_wallet SET balance=balance+$1, updated_at=NOW() WHERE user_id=$2`, [amount, userId]);
        await cbClient.query(`INSERT INTO transactions (user_id,type,amount,description) VALUES ($1,'credit',$2,$3)`, [userId, amount, `🎁 Cashback: ${desc}`]);
        await cbClient.query('COMMIT');
        earned.push({ rule: ruleType, amount, label: desc });
      } catch (_e) { await cbClient.query('ROLLBACK').catch(() => {}); }
      finally { cbClient.release(); }
    }

    /* Aadha kar diya gaya - partner programme aa jaane ke baad.

       Ab grahak ko kamane ka ek doosra, bada raasta mil chuka hai, to har ride
       par itni cashback dene ki zaroorat nahi rahi. Rakam aadhi, aur poore rupaye
       me neeche ki taraf: 15 ka 7 (7.5 nahi) aur 5 ka 2. Neeche ki taraf isliye
       ki "aadha" se zyada kabhi na de baithe, aur poore rupaye isliye ki ye
       sankhya grahak ko dikhti bhi hai - "Rs 7.50 cashback" padhne me kharab hai.

       DHYAN: yahi soochi misc.js me DOBARA likhi hai, jahan se ye grahak ko
       dikhayi jaati hai. Dono ek saath badalti hain - warna app Rs 15 ka waada
       karega aur wallet me 7 aayenge, aur wo shikayat banegi. */
    if (fare > 100) await tryCashback('fare_over_100', 5, '₹100+ ride bonus');
    if (rideCount === 2) await tryCashback('second_ride_day', 5, '2nd ride of the day');
    if (rideCount === 3) await tryCashback('third_ride_day', 7, '3rd ride streak bonus');
    if (paymentMethod === 'wallet' && fare >= 50) await tryCashback('wallet_pay', 2, 'Wallet payment bonus');

    await addLoyaltyPoints(userId, 10);

    if (earned.length > 0) {
      const total = earned.reduce((s, e) => s + e.amount, 0);
      sendFCM(phone, '🎁 Cashback Received!', `₹${total} cashback added to your wallet!`, { type: 'cashback_earned', amount: String(total) }, { role: 'customer' }).catch(() => {});
    }
  } catch (_e) {}
  return earned;
}

// POST /api/rides/book
router.post('/book', gUser, gOwn('passenger_phone'), async (req, res) => {
  const { passenger_phone, pickup, drop_location, ride_type, pickup_lat, pickup_lng, drop_lat, drop_lng, discount, promo_code, route_polyline, route_type, rider_name, rider_phone, pickup_landmark, drop_note } = req.body;
  console.log(`[rides] 📥 book request: phone=${passenger_phone} type=${ride_type}`);
  if (!passenger_phone || String(passenger_phone).length !== 10) return res.status(400).json({ error: 'Valid phone do' });
  if (!pickup || !drop_location) return res.status(400).json({ error: 'Pickup and drop location required' });
  if (!['auto', 'bike', 'car', 'car_7', 'eriksha', 'luxury', 'green_bike', 'electric_auto'].includes(ride_type)) return res.status(400).json({ error: 'Invalid ride type' });
  try {
    const passenger = await db.query('SELECT * FROM users WHERE phone = $1', [passenger_phone]);
    if (passenger.rows.length === 0) { console.log(`[rides] ❌ book blocked: phone=${passenger_phone} reason=passenger_not_found`); return res.status(404).json({ error: 'Passenger not found' }); }
    {
      // Server-side block/suspend (the app also checks, but must not be the only gate)
      const pu = passenger.rows[0];
      const suspendedNow = pu.is_suspended && (!pu.suspended_until || new Date(pu.suspended_until) > new Date());
      if (pu.is_blocked || suspendedNow) {
        console.log(`[rides] ❌ book blocked: phone=${passenger_phone} reason=${pu.is_blocked ? 'blocked' : 'suspended'}`);
        return res.status(403).json({ error: pu.is_blocked ? 'Your account is blocked. Please contact support.' : 'Your account is suspended right now. Please contact support.', restricted: true });
      }
    }
    if (passenger.rows[0].booking_restricted) {
      console.log(`[rides] ❌ book blocked: phone=${passenger_phone} reason=booking_restricted`);
      return res.status(403).json({ error: '🚫 Your account is temporarily on hold due to a pending payment from a previous ride. Please contact support: help@sppero.com', restricted: true });
    }

    // ── Supersede the customer's own abandoned search ────────────────────────
    // A customer can only be on one trip, but nothing stopped them holding two
    // rides in 'requested' at once. Real sequence this caused: ride A is
    // booked, the driver dismisses the offer, the customer app then dies before
    // it can cancel — so A is left sitting in 'requested' with nobody watching
    // it. The customer reopens the app, books ride B, gets a driver. Minutes
    // later A's dispatch escalation fires, checks A's OWN status, finds it
    // still 'requested', and pushes "😔 No Driver Found" — to a customer whose
    // driver is already on the way. Alarming and completely wrong.
    //
    // The escalation guard could not catch this: it asks "is this ride still
    // requested?", never "has this customer moved on?". Fixing it here instead
    // means the stale ride is genuinely gone rather than merely silenced, so
    // every other consumer (cron sweeps, admin lists, the customer's own ride
    // history) sees a consistent picture too.
    //
    // Deliberately ONLY 'requested': a ride with a driver already committed
    // ('matched'/'arrived'/'started') must never be cancelled out from under a
    // driver who is en route, and 'scheduled' rides are future bookings that
    // legitimately coexist with a ride happening right now.
    //
    // The is_scheduled exclusion is NOT redundant with that. A scheduled ride
    // does not stay in 'scheduled' — rideWorker's _bmqDispatchScheduledRide
    // flips it to 'requested' when its departure time arrives (rideWorker.js
    // ~643) so the normal dispatch loop can pick it up. Without this clause, a
    // customer booking an instant ride during that dispatch window would
    // silently cancel their own scheduled ride. Matching on scheduled_at too,
    // since is_scheduled was added later and older rows may predate it.
    try {
      const superseded = await db.query(
        `UPDATE rides SET status='cancelled', cancelled_by='system',
                cancel_reason='Superseded by a newer booking'
          WHERE passenger_id=$1 AND status='requested'
            AND COALESCE(is_scheduled, FALSE) = FALSE
            AND scheduled_at IS NULL
          RETURNING id`,
        [passenger.rows[0].id]
      );
      for (const row of superseded.rows) {
        // Same invalidation every other cancel path performs — without it the
        // old ride keeps being served from Redis as if it were still live.
        clearRideCache(row.id).catch(() => {});
        console.log(`[rides] 🧹 superseded stale requested ride=${row.id} for phone=${passenger_phone}`);
      }
    } catch (e) {
      // Never block a booking on cleanup of an old one.
      console.warn('[rides] supersede check failed:', e.message);
    }

    const { dist: distance, dur: durationMin } = saneTrip(req.body.distance, req.body.duration_min, pickup_lat, pickup_lng, drop_lat, drop_lng);
    const fareRes = await db.query('SELECT * FROM fare_settings WHERE vehicle_type = $1', [ride_type]);
    const defaultFares = {
      luxury:        { base_fare: 80,  per_km_rate: 25, per_km_rate_t2: 28, per_km_rate_t3: 30, time_rate: 1.5,  platform_fee: 3.0, min_fare: 120, night_multiplier: 1.8, night_start: '22:00', night_end: '06:00' },
      car:           { base_fare: 40,  per_km_rate: 15, per_km_rate_t2: 17, per_km_rate_t3: 18, time_rate: 1.0,  platform_fee: 2.5, min_fare: 65,  night_multiplier: 1.5, night_start: '22:00', night_end: '06:00' },
      auto:          { base_fare: 25,  per_km_rate: 12, per_km_rate_t2: 14, per_km_rate_t3: 15, time_rate: 0.75, platform_fee: 2.0, min_fare: 45,  night_multiplier: 1.5, night_start: '22:00', night_end: '06:00' },
      eriksha:       { base_fare: 20,  per_km_rate: 10, per_km_rate_t2: 11, per_km_rate_t3: 12, time_rate: 0.65, platform_fee: 2.0, min_fare: 35,  night_multiplier: 1.3, night_start: '22:00', night_end: '06:00' },
      bike:          { base_fare: 15,  per_km_rate: 8,  per_km_rate_t2: 9,  per_km_rate_t3: 10, time_rate: 0.5,  platform_fee: 2.0, min_fare: 30,  night_multiplier: 1.3, night_start: '22:00', night_end: '06:00' },
      green_bike:    { base_fare: 12,  per_km_rate: 6,  per_km_rate_t2: 7,  per_km_rate_t3: 8,  time_rate: 0.4,  platform_fee: 2.0, min_fare: 25,  night_multiplier: 1.2, night_start: '22:00', night_end: '06:00' },
      electric_auto: { base_fare: 20,  per_km_rate: 9,  per_km_rate_t2: 11, per_km_rate_t3: 12, time_rate: 0.6,  platform_fee: 2.0, min_fare: 38,  night_multiplier: 1.3, night_start: '22:00', night_end: '06:00' },
    };
    const f = fareRes.rows[0] || defaultFares[ride_type] || defaultFares.auto;
    const hour = getISTHour();
    const nightStart = parseInt(String(f.night_start || '22').split(':')[0]);
    const nightEnd   = parseInt(String(f.night_end   || '6').split(':')[0]);
    const isNight = hour >= nightStart || hour < nightEnd;
    const fareCalc = calculateFare(f, distance, durationMin, isNight);
    const fare = fareCalc.fare;
    const platFee = fareCalc.platform_fee;

    // High-value city rides (>₹3000, rare) also require the 1/3 advance.
    let advanceAmount = 0, advanceOrderId = null, advancePaymentId = null;
    if (requiresAdvance(fare)) {
      const adv = req.body.advance || {};
      // expectAtLeast is measured against the fare THIS server just computed,
      // not the estimate the app asked the advance order for.
      const v = await verifyAdvancePayment({
        order_id: adv.order_id, payment_id: adv.payment_id, signature: adv.signature,
        expectAtLeast: advanceForFare(fare),
      });
      if (!v.ok) return res.status(402).json({ error: v.error || 'Advance payment required', advance_required: true, advance_amount: Math.round(fare / 3) });
      advanceAmount = v.amount; advanceOrderId = adv.order_id; advancePaymentId = adv.payment_id;
    }

    // "Book for someone else" — trim to null so a blank string never sits in
    // the column as truthy; only store rider_phone if it looks like a real
    // 10-digit number (matches what the customer app itself requires).
    const riderNameVal  = (rider_name  || '').trim() || null;
    const riderPhoneVal = /^[0-9]{10}$/.test(String(rider_phone || '').trim()) ? String(rider_phone).trim() : null;

    /* What the promo is actually worth, decided here rather than accepted from
       the request. `discount` used to go straight from the body into the
       column, and net fare is `fare - discount`, so a request carrying
       `discount: 5000` on a ₹200 ride produced a free ride — no check that the
       code existed, was live, was allowed for this rider, or was worth
       anything near that. The rules already existed in /api/promo/validate;
       booking simply never asked.

       Resolved against the fare the SERVER just computed, not the one the app
       thinks it is, so a percentage code cannot be stretched by understating
       the ride either. Capped by what was requested as well, so this can only
       ever reduce a discount, never invent one. */
    const promoResolved = await resolvePromoDiscount(promo_code, fare, passenger_phone);
    const askedDiscount = Math.max(0, parseFloat(discount) || 0);
    const finalDiscount = Math.min(askedDiscount, promoResolved.discount);
    if (askedDiscount > finalDiscount) {
      console.warn(`[rides] discount trimmed ${askedDiscount} -> ${finalDiscount} for ${passenger_phone} code=${promo_code || 'none'} (${promoResolved.reason || 'worth less'})`);
    }

    // Surge is NOT applied at booking — it's offered to customer only after no driver accepts
    const ride = await db.query(
      `INSERT INTO rides (passenger_id, pickup, drop_location, ride_type, fare, status, pickup_lat, pickup_lng, drop_lat, drop_lng, discount, promo_code, distance_km, platform_fee, route_polyline, route_type, advance_amount, advance_status, advance_order_id, advance_payment_id, rider_name, rider_phone, est_duration_min, booked_is_night)
       VALUES ($1, $2, $3, $4, $5, 'requested', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23) RETURNING *`,
      [passenger.rows[0].id, pickup, drop_location, ride_type, fare, pickup_lat || null, pickup_lng || null, drop_lat || null, drop_lng || null, finalDiscount, promo_code || null, distance, platFee, route_polyline || null, route_type || null, advanceAmount, advanceAmount > 0 ? 'paid' : 'none', advanceOrderId, advancePaymentId, riderNameVal, riderPhoneVal, Math.round(durationMin * 10) / 10, !!isNight]
    );

    const disc = finalDiscount;
    const netFare = Math.max(0, fare - disc);
    const _rideId = ride.rows[0].id, _pLat = pickup_lat || null, _pLng = pickup_lng || null;
    console.log(`[rides] ✅ booked ride=${_rideId} type=${ride_type} phone=${passenger_phone}`);

    // Freeze a landmark onto the ride so the driver's screen can say "near X".
    // Prefer whatever the customer actually saw and confirmed on the booking
    // screen; fall back to resolving it here so rides from older app builds
    // (which send nothing) still get one. Written as a separate UPDATE rather
    // than a column on the INSERT above so a Places lookup can never delay, or
    // fail, a booking — the ride is already committed by this point.
    (async () => {
      try {
        const name = pickup_landmark || await landmarkFor(_pLat, _pLng);
        if (name) await db.query(`UPDATE rides SET pickup_landmark=$1 WHERE id=$2`, [name, _rideId]);
        // The customer's own words for the last 100 metres. Trimmed and length
        // capped here as well as client-side — the client cap is a courtesy,
        // this one is the actual guarantee.
        if (drop_note && String(drop_note).trim()) {
          await db.query(`UPDATE rides SET drop_note=$1 WHERE id=$2`,
            [String(drop_note).trim().slice(0, 140), _rideId]);
        }
      } catch (_e) { /* cosmetic only */ }
    })();
    res.json({ message: 'Searching for a driver...', fare: '₹' + fare, net_fare: netFare, discount: disc, distance: distance + ' km', ride_id: _rideId, status: 'requested', surge_multiplier: 1.0, platform_fee: platFee, dist_fare: fareCalc.dist_fare, time_fare: fareCalc.time_fare, base_fare: fareCalc.base_fare, is_night: fareCalc.is_night });

    // 2s delay: customer needs time to join the socket room before any rideUpdate events fire.
    // Without this, instant-escalation (0 drivers) emits surge_offer before the room is joined.
    setTimeout(() => assignRideToNextDriver(_rideId, _pLat, _pLng, ride_type).catch(e => console.error('[RIDE_ASSIGN_FAIL]', e.message)), 2000);
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// GET /api/rides/surge-check — surge multiplier for a pickup location
router.get('/surge-check', async (req, res) => {
  const { lat, lng } = req.query;
  const multiplier = await getSurgeMultiplier(parseFloat(lat), parseFloat(lng));
  const label = multiplier >= 2.0 ? '2x' : multiplier >= 1.5 ? '1.5x' : multiplier >= 1.3 ? '1.3x' : multiplier > 1.0 ? '1.2x' : null;
  res.json({ surge: multiplier, label, is_surge: multiplier > 1.0 });
});

// POST /api/rides/:id/driver-location — driver posts live GPS during active ride
router.post('/:id/driver-location', gUser, gOwn('phone'), async (req, res) => {
  const { lat, lng, phone } = req.body;
  const rideId = req.params.id;
  if (!lat || !lng) return res.status(400).json({ error: 'lat lng required' });
  try {
    // Update driver_locations table
    if (phone) {
      await db.query(`
        UPDATE driver_locations SET lat=$1, lng=$2, updated_at=NOW() WHERE phone=$3
      `, [lat, lng, phone]);
    }
    // Emit to customer's socket room
    emitToRoom('ride_' + rideId, 'driverMoved', { lat, lng });
    res.json({ ok: true });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// GET /api/rides/status/:rideId
// Reads status from Redis (fast) — falls back to Postgres for full row
router.get('/status/:rideId', gUser, gRide('rideId'), async (req, res) => {
  if (!req.params.rideId || req.params.rideId === 'undefined' || req.params.rideId === 'null')
    return res.status(400).json({ error: 'Invalid ride ID' });
  try {
    const rideId = req.params.rideId;
    const [cachedData, cachedStatus] = await Promise.all([
      getRideData(rideId).catch(() => null),
      getRideStatus(rideId).catch(() => null),
    ]);

    // Redis hit — skip DB entirely
    if (cachedData) {
      if (cachedStatus) cachedData.status = cachedStatus;
      return res.json({ ride: cachedData });
    }

    // Cache miss — hit DB
    const result = await db.query(
      `SELECT r.*, u.name as driver_name, u.phone as driver_phone,
              d.vehicle_no, d.vehicle_brand, d.vehicle_model, d.upi_id as driver_upi_id,
              d.verification_status as driver_verification_status, d.rating as driver_rating,
              d.face_photo as driver_photo, d.vehicle_photo as driver_vehicle_photo
       FROM rides r
       LEFT JOIN users u ON r.driver_id = u.id
       LEFT JOIN drivers d ON r.driver_id = d.id
       WHERE r.id = $1`,
      [rideId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Ride not found' });
    const ride = { ...result.rows[0] };
    if (cachedStatus) ride.status = cachedStatus;
    if (ride.driver_phone) {
      ride.driver_phone_masked = maskPhone(ride.driver_phone);
      delete ride.driver_phone;
    }
    ride.net_fare = Math.max(0, parseFloat(ride.fare || 0) - parseFloat(ride.discount || 0));
    // Cache for future polls (only while ride is active with driver assigned)
    if (['matched', 'arrived', 'started'].includes(ride.status)) {
      setRideData(rideId, ride).catch(() => {});
    }
    res.json({ ride });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// POST /api/rides/accept
router.post('/accept', gUser, gOwn('driver_phone'), async (req, res) => {
  // Naapne ke liye - "tez lagta hai" aur "tez hai" do alag baatein hain, aur
  // log me likha hua number hi doosri wali sabit karta hai.
  const t0 = Date.now();
  // Har padaav ka apna waqt. Andaaze se optimise karna galat jagah mehnat
  // karne ka sabse aam tarika hai - pehle dekho waqt jaata kahan hai.
  const mark = {};
  const at = (k) => { mark[k] = Date.now() - t0; };
  const { ride_id, driver_phone } = req.body;
  if (!ride_id || !driver_phone) return res.status(400).json({ success: false, message: 'ride_id and driver_phone required' });
  try {
    /* Dono saath-saath - ek doosre se koi lena-dena nahi hai.

       Pehle ye ek ke baad ek chalte the, aur doosra pehle ka intezaar karta tha
       bina kisi wajah ke. Accept ke raaste par har chakkar seedha us waqt me
       judta hai jo driver ungli uthaye baitha rehta hai. */
    const [driver, offerInfo] = await Promise.all([
      db.query('SELECT id FROM users WHERE phone=$1', [driver_phone]),
      // Broadcast: offered_phones me pada koi bhi driver window ke andar le
      // sakta hai. Claim se PEHLE padh rahe hain, taaki baaki ko turant bataya
      // ja sake ki ride chali gayi.
      db.query(
        `SELECT offered_phones FROM rides WHERE id=$1 AND status='requested' AND driver_id IS NULL`,
        [ride_id]),
    ]);
    at('lookup');
    if (!driver.rows[0]) return res.status(404).json({ success: false, message: 'Driver not found' });

    const otp = Math.floor(1000 + Math.random() * 9000).toString();
    const offeredPhones = offerInfo.rows[0]?.offered_phones || [];

    // Eligibility: driver must be in offered_phones OR directly assigned (favourite buddy), AND window still open
    const claim = await db.query(
      `UPDATE rides SET assigned_to_phone=$2, assignment_expires_at=NULL, assignment_queue='[]'
       WHERE id=$1 AND status='requested' AND driver_id IS NULL
         AND (
           $2 = ANY(COALESCE(offered_phones, '{}'))
           OR assigned_to_phone = $2
         )
         AND assignment_expires_at > NOW()
       RETURNING id`,
      [ride_id, driver_phone]
    );
    at('claim');
    if (!claim.rows[0]) return res.json({ success: false, message: 'Ride window expired or claimed by another driver — check the next one!' });

    /* Baaki drivers ko ABHI batao - yahi wo pal hai jab ride li ja chuki hai.

       Ye pehle transitionRide aur metrics ke BAAD jaata tha, yaani paanch aur
       DB chakkar baad. Tab tak doosre driver apni screen par ek aisi ride ka
       popup dekhte rehte the jo unke haath se ja chuki thi - aur us par ungli
       maarte the. Claim jeet chuka hai; is baat ko rokne ki koi wajah nahi.

       Socket par, FCM par nahi: ye ek popup band karne ki khabar hai, phone
       bajane ki nahi. */
    const otherDrivers = offeredPhones.filter(p => p !== driver_phone);
    const io = getIO && getIO();
    for (const phone of otherDrivers) {
      emitToRoom('driver_' + phone, 'rideTaken', { rideId: ride_id, message: 'Ride was taken by another driver' });
      /* App closed or in the background (no live socket): the "New Ride
         Request" alarm would sit in the tray and lead nowhere. Replace it,
         by the same tag, with a silent note on the low-importance channel. */
      const live = io?.sockets?.adapter?.rooms?.get('driver_' + phone)?.size;
      if (!live) sendFCM(phone, 'Ride kisi aur ne le li', 'Ye ride ab available nahi hai — agli ride ka intezaar karein.',
        { type: 'ride_taken', ride_id: String(ride_id) },
        { channelId: 'driver_status', role: 'driver', tag: 'ride_offer_' + ride_id }).catch(() => {});
    }

    /* Dono sirf PADHTE hain aur ek doosre se koi lena-dena nahi rakhte - to
       saath-saath. Ek ke baad ek chalane par driver do chakkar ka intezaar
       karta tha jahan ek kaafi tha. */
    const [dInfo, rideForEta] = await Promise.all([
      db.query(
        `SELECT u.name, d.vehicle_no, d.vehicle_brand, d.vehicle_model, d.rating, d.verification_status, d.face_photo, d.vehicle_photo, d.upi_id
         FROM users u JOIN drivers d ON u.id=d.id WHERE u.id=$1`, [driver.rows[0].id]),
      db.query(`SELECT pickup_lat, pickup_lng, ride_type, is_parcel, receiver_phone FROM rides WHERE id=$1`, [ride_id]),
    ]);
    at('card');
    const di = dInfo.rows[0];
    const driverCard = di
      ? { name: di.name, vehicle_no: di.vehicle_no, vehicle_brand: di.vehicle_brand, vehicle_model: di.vehicle_model, rating: di.rating, verified: di.verification_status === 'approved', photo: di.face_photo || null, vehicle_photo: di.vehicle_photo || null, upi_id: di.upi_id || null }
      : null;

    // Estimated ETA - upar wale Promise.all se aayi jankari par
    let etaEstimateMin = null;
    if (rideForEta.rows[0]) {
      const { pickup_lat, pickup_lng, ride_type } = rideForEta.rows[0];
      const driverLoc = driverLocations[driver_phone];
      if (driverLoc && pickup_lat && pickup_lng) {
        const distKm = haversineKm(driverLoc.lat, driverLoc.lng, parseFloat(pickup_lat), parseFloat(pickup_lng));
        const speed = AVG_SPEED_KMH_ETA[ride_type] || 18;
        etaEstimateMin = Math.max(1, Math.round((distKm / speed) * 60) + 1);
      }
    }

    // Parcel deliveries need a second OTP for the drop — the sender's
    // start_otp above only proves the driver picked up from the right
    // person; delivery_otp proves the package reached the right person too.
    // Shown to the sender in-app (MatchingScreen/InRideScreen) with a share
    // button — deliberately not auto-SMS'd to the receiver: that depended on
    // Fast2SMS actually delivering, for no real benefit since the sender is
    // already right here and can share it however they prefer.
    const isParcelRide = !!rideForEta.rows[0]?.is_parcel;
    const deliveryOtp = isParcelRide ? Math.floor(1000 + Math.random() * 9000).toString() : null;

    // State machine: validated DB update + socket + FCM
    await transitionRide(ride_id, 'matched', {
      extraFields: isParcelRide
        ? { start_otp: otp, delivery_otp: deliveryOtp, driver_id: driver.rows[0].id }
        : { start_otp: otp, driver_id: driver.rows[0].id },
      socketData:  isParcelRide
        ? { start_otp: otp, delivery_otp: deliveryOtp, driver: driverCard }
        : { start_otp: otp, driver: driverCard },
    });

    at('transition');
    // Driver ko ab bata do - ride uski ho chuki hai. Neeche jo bacha hai wo
    // hisaab-kitaab hai, khabar nahi, aur uska intezaar karane ki wajah nahi.
    res.json({ success: true, message: 'Ride accepted!', otp });
    const total = Date.now() - t0;
    /* Padaav-war todkar SIRF tab jab dher ho - warna har ride ke saath ek lambi
       line log bhar degi aur asli baat usi shor me doob jayegi. */
    console.log('[accept] ' + ride_id + ' -> ' + driver_phone + '  ' + total + 'ms'
      + (total > 400
          ? '  | lookup ' + mark.lookup + '  claim ' + (mark.claim - mark.lookup)
            + '  card ' + (mark.card - mark.claim) + '  transition ' + (mark.transition - mark.card)
          : ''));

    /* Jawab ke BAAD. Ye chaar query kisi ke phone tak nahi jaati:

         driver_matched_at + eta   - baad me ETA sudharne ke liye
         driver_metrics x3         - acceptance rate ka hisaab

       Inme se koi bhi gir jaye to ride par koi asar nahi padta, isliye har ek
       apna catch rakhti hai. Pehle ye chaaron driver ko rok kar rakhti thi. */
    (async () => {
      await db.query(
        `UPDATE rides SET driver_matched_at=NOW()${etaEstimateMin ? ', eta_estimate_min=$2' : ''} WHERE id=$1`,
        etaEstimateMin ? [ride_id, etaEstimateMin] : [ride_id]
      ).catch(() => {});
      await db.query(
        `INSERT INTO driver_metrics (phone, rides_accepted, idle_since) VALUES ($1, 1, NOW())
         ON CONFLICT (phone) DO UPDATE SET rides_accepted=driver_metrics.rides_accepted+1, idle_since=NOW()`,
        [driver_phone]
      );
      const dm = await db.query('SELECT rides_offered, rides_accepted FROM driver_metrics WHERE phone=$1', [driver_phone]);
      if (dm.rows[0] && dm.rows[0].rides_offered > 0) {
        const rate = (parseFloat(dm.rows[0].rides_accepted) / parseFloat(dm.rows[0].rides_offered)) * 100;
        await db.query('UPDATE driver_metrics SET acceptance_rate=$1 WHERE phone=$2', [Math.min(100, rate).toFixed(2), driver_phone]);
      }
    })().catch(e => console.error('[accept] baad ka hisaab:', e.message));
  } catch (err) {
    if (err.message && err.message.includes('Concurrent transition')) {
      return res.json({ success: false, message: 'Ride was taken by another driver — check the next one!' });
    }
    console.error('[rides] accept:', err.message);
    res.status(500).json({ error: 'Something went wrong — please try again' });
  }
});

// POST /api/rides/reject-offer
// In broadcast system: driver dismisses the popup. Broadcast window keeps running for other drivers.
// Just track the rejection so this driver won't see the ride again.
router.post('/reject-offer', gUser, gOwn('driver_phone'), async (req, res) => {
  const { ride_id, driver_phone } = req.body;
  try {
    // Add to rejected_phones so pending-ride won't show it again to this driver
    await db.query(
      `UPDATE rides SET rejected_phones = array_append(COALESCE(rejected_phones, '{}'), $1::text)
       WHERE id=$2 AND status='requested' AND driver_id IS NULL
         AND NOT ($1 = ANY(COALESCE(rejected_phones, '{}')))`,
      [driver_phone, ride_id]
    ).catch(() => {});

    // Update acceptance rate
    db.query('SELECT rides_offered, rides_accepted FROM driver_metrics WHERE phone=$1', [driver_phone])
      .then(dm => {
        if (dm.rows[0] && parseFloat(dm.rows[0].rides_offered) > 0) {
          const rate = (parseFloat(dm.rows[0].rides_accepted) / parseFloat(dm.rows[0].rides_offered)) * 100;
          db.query('UPDATE driver_metrics SET acceptance_rate=$1 WHERE phone=$2', [Math.min(100, rate).toFixed(2), driver_phone]).catch(() => {});
        }
      }).catch(() => {});

    // Favourite buddy declined notification
    db.query(
      `SELECT 1 FROM favourite_drivers f
       JOIN rides r ON r.passenger_id = f.customer_id
       JOIN users d ON f.driver_id = d.id
       WHERE r.id=$1 AND d.phone=$2 LIMIT 1`,
      [ride_id, driver_phone]
    ).then(fav => {
      if (fav.rows[0]) emitToRoom('ride_' + ride_id, 'rideUpdate', { rideId: ride_id, status: 'buddy_declined' });
    }).catch(() => {});

    res.json({ success: true });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// POST /api/rides/arrived
router.post('/arrived', gUser, gOwn('driver_phone'), async (req, res) => {
  const { ride_id, driver_phone, driver_lat, driver_lng } = req.body;
  if (!driver_phone) return res.status(400).json({ error: 'driver_phone required' });
  try {
    const owner = await db.query(
      `SELECT r.status FROM rides r JOIN users u ON r.driver_id=u.id WHERE r.id=$1 AND u.phone=$2`, [ride_id, driver_phone]
    );
    if (!owner.rows[0]) return res.status(403).json({ error: 'This ride does not belong to you' });
    // A repeat after a lost answer on a weak network: already arrived = fine.
    if (owner.rows[0].status === 'arrived') return res.json({ success: true, repeat: true, message: 'Pickup pe pahunch gaye!' });

    // Fetch ETA data before transitioning so we can compute correction
    const etaRow = await db.query(
      `SELECT pickup_lat, pickup_lng, ride_type, driver_matched_at, eta_estimate_min FROM rides WHERE id=$1`, [ride_id]
    ).catch(() => ({ rows: [] }));

    await transitionRide(ride_id, 'arrived', {
      extraFields: {
        driver_lat_at_pickup: driver_lat || null,
        driver_lng_at_pickup: driver_lng || null,
      },
    });

    // Learn this as a known-good boarding spot. Where the driver actually
    // stopped is far better evidence than where the customer dropped the pin:
    // it is by definition somewhere a vehicle could reach and wait. Strictly
    // fire-and-forget — a suggestion feature must never delay or fail an
    // arrival, which is a time-critical driver action.
    if (driver_lat != null && driver_lng != null) {
      recordSuccessfulPickup(driver_lat, driver_lng).catch(() => {});
    }

    // Update dynamic ETA correction — fire and forget
    (async () => {
      try {
        const r = etaRow.rows[0];
        if (!r || !r.driver_matched_at || !r.eta_estimate_min || !r.pickup_lat) return;
        const actualMin = (Date.now() - new Date(r.driver_matched_at).getTime()) / 60000;
        if (actualMin < 0.5 || actualMin > 60) return; // ignore outliers
        const correction = actualMin / parseFloat(r.eta_estimate_min);
        if (correction < 0.3 || correction > 4) return; // discard extreme outliers
        const geocell = _etaGeoCell(r.pickup_lat, r.pickup_lng);
        const vehicleType = r.ride_type || 'auto';
        // Rolling weighted average: new = old * (n/(n+1)) + correction * (1/(n+1))
        await db.query(`
          INSERT INTO eta_zone_corrections (geocell, vehicle_type, correction_factor, sample_count, updated_at)
          VALUES ($1, $2, $3, 1, NOW())
          ON CONFLICT (geocell, vehicle_type) DO UPDATE SET
            correction_factor = (eta_zone_corrections.correction_factor * LEAST(eta_zone_corrections.sample_count, 19) + $3) / (LEAST(eta_zone_corrections.sample_count, 19) + 1),
            sample_count      = eta_zone_corrections.sample_count + 1,
            updated_at        = NOW()
        `, [geocell, vehicleType, correction.toFixed(3)]);
      } catch (_e) {}
    })();

    res.json({ success: true, message: 'Pickup pe pahunch gaye!' });
  } catch (err) {
    if (err.message?.includes('Invalid transition') || err.message?.includes('Concurrent transition'))
      return res.status(409).json({ error: 'Ride cannot be set to arrived in this state' });
    console.error('[rides] arrived:', err.message);
    res.status(500).json({ error: 'Something went wrong — please try again' });
  }
});

// POST /api/rides/start
const OTP_MAX_TRIES = 5;

router.post('/start', gUser, gOwn('driver_phone'), async (req, res) => {
  const { ride_id, otp, driver_phone } = req.body;
  if (!driver_phone) return res.status(400).json({ success: false, message: 'driver_phone required' });
  try {
    const check = await db.query(
      `SELECT r.status, r.start_otp, r.otp_fail_count, r.otp_locked_at, r.otp_unlock_requested_at, u.phone as dr_phone
         FROM rides r LEFT JOIN users u ON r.driver_id=u.id WHERE r.id=$1`, [ride_id]);
    const row = check.rows[0];
    if (!row) return res.status(404).json({ success: false, message: 'Ride not found' });
    // Ownership first, and a ride with no driver belongs to nobody. Before, the
    // OTP was compared first (telling any caller whether a guess was right)
    // and a ride with no driver_id skipped the ownership check entirely.
    if (row.dr_phone !== driver_phone)
      return res.status(403).json({ success: false, message: 'This ride does not belong to you' });
    // Repeat of a start that already went through (the first answer was lost
    // on a weak network): say yes again instead of "confirm arrived first".
    if (row.status === 'started' && String(row.start_otp) === String(otp || '')) {
      console.log(`[start] ${ride_id} by ${driver_phone} — already started, repeat ok`);
      return res.json({ success: true, message: 'Trip started!', repeat: true });
    }
    if (row.otp_locked_at)
      return res.status(423).json({ success: false, locked: true, unlock_requested: !!row.otp_unlock_requested_at,
        message: 'OTP locked after 5 wrong tries. Request an unlock from Sppero support.' });

    if (String(row.start_otp) !== String(otp || '')) {
      const up = await db.query(
        `UPDATE rides SET otp_fail_count = COALESCE(otp_fail_count,0) + 1,
                otp_locked_at = CASE WHEN COALESCE(otp_fail_count,0) + 1 >= $2 THEN NOW() ELSE otp_locked_at END
          WHERE id=$1 RETURNING otp_fail_count, otp_locked_at`, [ride_id, OTP_MAX_TRIES]);
      const n = up.rows[0]?.otp_fail_count || OTP_MAX_TRIES;
      if (up.rows[0]?.otp_locked_at) {
        db.query(`SELECT passenger_phone FROM rides WHERE id=$1`, [ride_id]).then(r => {
          const p = r.rows[0]?.passenger_phone;
          if (p) sendFCM(p, '🔒 Ride OTP locked', 'Your driver entered a wrong OTP 5 times, so this ride is on hold for safety. Sppero support will check it. Never share your OTP until you are in the vehicle.', { type: 'otp_locked', ride_id: String(ride_id) }, { role: 'customer' }).catch(() => {});
        }).catch(() => {});
        emitToRoom('ride_' + ride_id, 'otpLock', { rideId: ride_id, locked: true });
        const adminPhone = process.env.ADMIN_ALERT_PHONE;
        if (adminPhone) sendFCM(adminPhone, '🔒 Ride OTP locked', `Ride ${ride_id}: 5 wrong start OTPs by ${driver_phone}. Review in admin → Support.`, { type: 'health_alert', ride_id: String(ride_id) }, {}).catch(() => {});
        return res.status(423).json({ success: false, locked: true, unlock_requested: false,
          message: 'Wrong OTP 5 times — this ride is locked. Request an unlock from Sppero support.' });
      }
      const left = Math.max(0, OTP_MAX_TRIES - n);
      console.log(`[start] ${ride_id} by ${driver_phone} — wrong OTP, ${left} left`);
      return res.status(400).json({ success: false, attempts_left: left,
        message: `Incorrect OTP! ${left} ${left === 1 ? 'try' : 'tries'} left.` });
    }

    await transitionRide(ride_id, 'started');
    // Record actual trip start time so /complete can calculate real time fare
    db.query(`UPDATE rides SET trip_started_at = NOW(), otp_fail_count = 0 WHERE id = $1`, [ride_id]).catch(() => {});
    console.log(`[start] ${ride_id} by ${driver_phone} — started`);
    res.json({ success: true, message: 'Trip started!' });
  } catch (err) {
    if (err.message?.includes('Invalid transition') || err.message?.includes('Concurrent transition'))
      { console.log(`[start] ${ride_id} by ${driver_phone} — 409 ${err.message}`);
        return res.status(409).json({ success: false, message: 'Trip cannot start yet — please confirm arrived first' }); }
    console.error('[rides] start:', err.message);
    res.status(500).json({ error: 'Something went wrong — please try again' });
  }
});

/* Driver asks support to unlock a ride whose start OTP got locked. One open
   request per lock; the admin sees it in Support → Locked rides. */
router.post('/otp-unlock-request', gUser, gOwn('driver_phone'), async (req, res) => {
  const { ride_id, driver_phone } = req.body;
  const reason = String(req.body.reason || '').trim().slice(0, 300);
  if (!ride_id || !driver_phone) return res.status(400).json({ success: false, message: 'ride_id and driver_phone required' });
  try {
    const r = await db.query(
      `UPDATE rides r SET otp_unlock_requested_at = NOW(), otp_unlock_reason = $3
         FROM users u
        WHERE r.id=$1 AND r.driver_id=u.id AND u.phone=$2 AND r.otp_locked_at IS NOT NULL
          AND r.status NOT IN ('completed','cancelled')
        RETURNING r.id`, [ride_id, driver_phone, reason || null]);
    if (!r.rows[0]) return res.status(404).json({ success: false, message: 'No locked ride found' });
    const adminPhone = process.env.ADMIN_ALERT_PHONE;
    if (adminPhone) sendFCM(adminPhone, '🔓 Unlock requested', `Ride ${ride_id}: driver asked to unlock the OTP. ${reason}`.trim(), { type: 'health_alert', ride_id: String(ride_id) }, {}).catch(() => {});
    res.json({ success: true, message: 'Request sent. Sppero support will check and unlock it.' });
  } catch (err) {
    console.error('[rides] otp-unlock-request:', err.message);
    res.status(500).json({ success: false, message: 'Something went wrong — please try again' });
  }
});

// (Legacy POST /api/rides/cancel removed — had no caller-identity check for
// customer cancels and no Redis cache invalidation; confirmed zero callers
// across both apps and the admin portal. Use /cancel-smart instead.)

// Helper: load cancel settings from DB (falls back to defaults if table missing)
async function getCancelSettings() {
  try {
    const r = await db.query('SELECT * FROM cancellation_settings ORDER BY id LIMIT 1');
    return r.rows[0] || { enabled: true, free_cancel_sec: 60, base_cancel_fee: 10, arrived_cancel_fee: 15, wait_fee_free_min: 3, wait_fee_per_min: 5 };
  } catch (_e) {
    return { enabled: true, free_cancel_sec: 60, base_cancel_fee: 10, arrived_cancel_fee: 15, wait_fee_free_min: 3, wait_fee_per_min: 5 };
  }
}

// GET /api/rides/cancel-info/:ride_id — live cancellation fee + wait fare for a ride
router.get('/cancel-info/:ride_id', gUser, gRide('ride_id'), async (req, res) => {
  if (!req.params.ride_id || req.params.ride_id === 'undefined' || req.params.ride_id === 'null')
    return res.status(400).json({ error: 'Invalid ride ID' });
  try {
    const rideRes = await db.query(
      `SELECT r.status, r.driver_id, r.arrived_at, r.fare,
              EXTRACT(EPOCH FROM (NOW() - r.created_at)) AS seconds_since_book,
              EXTRACT(EPOCH FROM (NOW() - r.arrived_at)) AS seconds_driver_waited
       FROM rides r WHERE r.id = $1`,
      [req.params.ride_id]
    );
    if (!rideRes.rows[0]) return res.status(404).json({ error: 'Ride not found' });
    const ride = rideRes.rows[0];
    const cs = await getCancelSettings();
    const secSinceBook = Math.round(ride.seconds_since_book || 0);
    const secDriverWaited = ride.arrived_at ? Math.max(0, Math.round(ride.seconds_driver_waited || 0)) : 0;

    // ── Cancel fee system ──
    let fee = 0, is_free = true, message = 'Free cancel';
    if (cs.enabled && ride.driver_id) {
      if (secSinceBook <= cs.free_cancel_sec) {
        fee = 0; is_free = true; message = `Free (${cs.free_cancel_sec - secSinceBook}s remaining)`;
      } else if (ride.status === 'arrived') {
        const waitMinutes = Math.floor(secDriverWaited / 60);
        const extraMinutes = Math.max(0, waitMinutes - cs.wait_fee_free_min);
        fee = cs.arrived_cancel_fee + extraMinutes * cs.wait_fee_per_min;
        is_free = false;
        message = `₹${fee} cancel fee (driver ${waitMinutes} min wait kar raha)`;
      } else {
        fee = cs.base_cancel_fee; is_free = false; message = `₹${fee} cancel fee`;
      }
    }

    // ── Wait fare system (separate) — ₹1/min after 3 min free ──
    const WAIT_FARE_FREE_MIN = 3;
    const WAIT_FARE_PER_MIN = 1;
    const waitFareMin = Math.floor(secDriverWaited / 60);
    const waitFareBillableMin = Math.max(0, waitFareMin - WAIT_FARE_FREE_MIN);
    const waitFareAdd = waitFareBillableMin * WAIT_FARE_PER_MIN;
    const origFare = Math.max(0, parseFloat(String(ride.fare || '0').replace(/[^0-9.]/g, '')) || 0) - parseFloat(ride.discount || 0);

    res.json({
      // cancel fee (existing)
      fee, is_free, message,
      driver_wait_sec: secDriverWaited,
      sec_since_book: secSinceBook,
      settings: cs,
      driver_status: ride.status,
      // wait fare (separate system)
      wait_fare_add: waitFareAdd,
      wait_fare_new_total: origFare + waitFareAdd,
      wait_fare_orig: origFare,
      wait_fare_free_min: WAIT_FARE_FREE_MIN,
      wait_fare_billable_min: waitFareBillableMin,
    });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// POST /api/rides/cancel-smart
router.post('/cancel-smart', gUser, gOwn('phone'), async (req, res) => {
  const { ride_id, cancelled_by, reason, phone } = req.body;
  try {
    const cs = await getCancelSettings();
    const rideRes = await db.query(
      `SELECT r.*, EXTRACT(EPOCH FROM (NOW() - r.created_at)) AS seconds_since_book,
              EXTRACT(EPOCH FROM (NOW() - r.arrived_at)) AS seconds_driver_waited,
              p.phone AS passenger_phone, u.phone AS driver_phone
       FROM rides r
       LEFT JOIN users p ON r.passenger_id = p.id
       LEFT JOIN users u ON r.driver_id = u.id
       WHERE r.id = $1`,
      [ride_id]
    );
    if (rideRes.rows.length === 0) return res.json({ success: false, message: 'Ride not found' });
    const ride = rideRes.rows[0];
    const secondsAfterBook = Math.round(ride.seconds_since_book || 0);
    const secDriverWaited  = ride.arrived_at ? Math.max(0, Math.round(ride.seconds_driver_waited || 0)) : 0;
    let penalty = 0;
    let message = 'Ride cancelled';

    // Pre-assigned rides: always free cancel, notify the driver their queued ride is gone
    if (ride.status === 'pre_assigned') {
      await db.query(`UPDATE rides SET status='cancelled' WHERE id=$1 AND status='pre_assigned'`, [ride_id]);
      if (ride.pre_accepted_driver_phone) {
        emitToRoom('driver_' + ride.pre_accepted_driver_phone, 'preRideCancelled', { rideId: ride_id });
      }
      return res.json({ success: true, penalty: 0, message: 'Ride cancelled (free)' });
    }

    // Idempotency guard FIRST, before any metrics/penalty side effects — a
    // retried or double-tapped cancel request for a ride that's already been
    // cancelled must bail out here, before touching customer trust score or
    // driver cancel-rate/suspension below. (Previously this guard ran last,
    // so a duplicate request still double-counted those side effects even
    // though the actual re-cancellation itself was correctly blocked.)
    // 'batch_offered' belongs here too. It is the status a parcel sits in for
    // the 30s a paired offer is out to drivers, and leaving it out meant a
    // customer trying to cancel in that window was told "Ride is already
    // started, completed, or cancelled" — which was simply untrue, and left
    // them with no way out of a parcel they had already paid for.
    const smartCancelRes = await db.query(
      `UPDATE rides SET status = 'cancelled' WHERE id = $1 AND status IN ('requested', 'pre_assigned', 'matched', 'arrived', 'batch_offered') RETURNING id, batch_id`,
      [ride_id]
    );
    if (!smartCancelRes.rows[0]) return res.json({ success: false, message: 'Ride is already started, completed, or cancelled' });

    // Cancelling one leg has to take the offer down, or the batch stays out to
    // drivers advertising a parcel that no longer exists — and the OTHER
    // sender's parcel would sit in 'batch_offered' until the timer released
    // it. expireBatchOffer only touches rows still in 'batch_offered', so the
    // leg just cancelled above is left alone and the partner is released and
    // re-dispatched normally.
    const cancelledBatchId = smartCancelRes.rows[0].batch_id;
    if (cancelledBatchId) {
      const { expireBatchOffer } = require('../services/parcelBatching');
      expireBatchOffer(cancelledBatchId).catch(e => console.error('[batching] cancel-release failed:', e.message));
    }

    if (cancelled_by === 'customer') {
      const today = new Date().toISOString().split('T')[0];
      let cm = await db.query('SELECT * FROM customer_metrics WHERE phone = $1', [phone]);
      if (cm.rows.length === 0) {
        await db.query('INSERT INTO customer_metrics (phone) VALUES ($1)', [phone]);
        cm = await db.query('SELECT * FROM customer_metrics WHERE phone = $1', [phone]);
      }
      const metrics = cm.rows[0];
      let cancelsToday = metrics.last_cancel_date && metrics.last_cancel_date.toISOString().split('T')[0] === today ? metrics.cancels_today : 0;

      if (!cs.enabled || secondsAfterBook <= cs.free_cancel_sec) {
        penalty = 0; message = `Free cancellation (within ${cs.free_cancel_sec}s)`;
      } else if (ride.driver_id) {
        if (ride.status === 'arrived') {
          const waitMin = Math.floor(secDriverWaited / 60);
          const extraMin = Math.max(0, waitMin - cs.wait_fee_free_min);
          penalty = cs.arrived_cancel_fee + extraMin * cs.wait_fee_per_min;
        } else {
          penalty = cs.base_cancel_fee;
        }
        if (cancelsToday >= 3) { penalty = cs.base_cancel_fee; }
        message = penalty > 0 ? `Cancel fee ₹${penalty}` : 'Free cancellation';
      }

      // Actually charge the cancellation fee to the customer's wallet and log
      // it in their transaction history — previously this `penalty` was only
      // ever calculated and shown in the response/cancellations table, never
      // collected. Advance-paid rides skip this: they already apply their own
      // (usually larger) penalty by reducing the advance refund further down,
      // so charging both here would double-penalize the same cancellation.
      // Wallet balance is allowed to go negative — this is money they owe for
      // cancelling, not a purchase gated on having funds; it nets out against
      // their next top-up or ride payment.
      const isAdvancePaidRide = parseFloat(ride.advance_amount || 0) > 0 && ride.advance_status === 'paid';
      if (penalty > 0 && !isAdvancePaidRide && ride.passenger_id) {
        // Wallet debit + its transaction-history log as one atomic unit —
        // previously these were two independently-.catch()'d queries, so a
        // failure on the second could leave a real debit with no ledger entry
        // (invisible in the customer's history), or a failure on the first
        // left the fee silently never collected with no flag to retry/reconcile.
        const feeClient = await db.connect();
        try {
          await feeClient.query('BEGIN');
          await feeClient.query(
            `INSERT INTO customer_wallet (user_id, balance) VALUES ($1, $2)
             ON CONFLICT (user_id) DO UPDATE SET balance = customer_wallet.balance - $3, updated_at = NOW()`,
            [ride.passenger_id, -penalty, penalty]
          );
          await feeClient.query(
            `INSERT INTO transactions (user_id, type, amount, description) VALUES ($1, 'debit', $2, $3)`,
            [ride.passenger_id, penalty, `Cancellation charge`]
          );
          await feeClient.query('COMMIT');
        } catch (e) {
          await feeClient.query('ROLLBACK').catch(() => {});
          console.error('[cancel-smart] cancellation fee charge failed, not collected:', e.message);
        } finally { feeClient.release(); }
      }

      const newTrust = Math.max(0, (metrics.trust_score || 100) - (penalty > 0 ? 5 : 2));
      await db.query(
        `UPDATE customer_metrics SET total_cancels = total_cancels + 1, cancels_today = $1, last_cancel_date = $2, trust_score = $3, is_flagged = $4 WHERE phone = $5`,
        [cancelsToday + 1, today, newTrust, newTrust < 50, phone]
      );
      if (ride.driver_phone)
        sendFCM(ride.driver_phone, '🚫 Ride Cancelled', `The customer cancelled the ride. Reason: ${reason || 'N/A'}`, { type: 'ride_cancelled' }, { channelId: 'ride_requests', role: 'driver' }).catch(() => {});
    }

    if (cancelled_by === 'driver') {
      const today = new Date().toISOString().split('T')[0];
      let dm = await db.query('SELECT * FROM driver_metrics WHERE phone = $1', [phone]);
      if (dm.rows.length === 0) {
        await db.query('INSERT INTO driver_metrics (phone) VALUES ($1)', [phone]);
        dm = await db.query('SELECT * FROM driver_metrics WHERE phone = $1', [phone]);
      }
      const metrics = dm.rows[0];
      let cancelsToday = metrics.last_cancel_date && metrics.last_cancel_date.toISOString().split('T')[0] === today ? metrics.cancels_today : 0;
      cancelsToday += 1;
      const totalCancelled = (metrics.rides_cancelled || 0) + 1;
      const totalAccepted = metrics.rides_accepted || 1;
      const cancelRate = (totalCancelled / (totalAccepted + totalCancelled)) * 100;
      let suspendedUntil = null;
      if (cancelRate > 25 || cancelsToday >= 5) {
        suspendedUntil = new Date(Date.now() + 2 * 60 * 60 * 1000);
        message = '⚠️ Too many cancellations! Suspended for 2 hours.';
      } else if (cancelRate > 15) {
        message = '⚠️ Warning: Your cancel rate is high — you will get fewer rides';
      }
      await db.query(
        `UPDATE driver_metrics SET rides_cancelled = $1, cancels_today = $2, last_cancel_date = $3, cancellation_rate = $4, suspended_until = $5 WHERE phone = $6`,
        [totalCancelled, cancelsToday, today, cancelRate.toFixed(2), suspendedUntil, phone]
      );
      if (ride.passenger_phone)
        sendFCM(ride.passenger_phone, '🚫 Driver Cancelled', `Reason: ${reason || 'N/A'}. Please book a new ride from the app.`, { type: 'ride_cancelled' }, { role: 'customer' }).catch(() => {});
    }

    // ── Advance refund tiers ─────────────────────────────────────────────────
    // Refund the 1/3 advance to the customer's wallet, minus a tiered penalty:
    //   • no driver yet / driver cancelled  → full refund
    //   • customer cancels ≤3 min after match → full refund (grace)
    //   • customer cancels >3 min after match → ₹100 penalty
    //   • customer cancels after driver arrived → ₹300 penalty
    let advanceRefund = 0, advancePenalty = 0;
    const advAmt = parseFloat(ride.advance_amount || 0);
    if (advAmt > 0 && ride.advance_status === 'paid') {
      if (cancelled_by === 'driver' || !ride.driver_id) {
        advancePenalty = 0;                                   // platform/driver's fault → full refund
      } else if (ride.status === 'arrived') {
        advancePenalty = 300;                                 // driver already at pickup
      } else if (secondsAfterBook > 180) {
        advancePenalty = 100;                                 // past the 3-min grace
      } else {
        advancePenalty = 0;                                   // within grace
      }
      advancePenalty = Math.min(advancePenalty, advAmt);
      advanceRefund  = Math.round((advAmt - advancePenalty) * 100) / 100;
      if (advanceRefund > 0 && ride.passenger_phone)
        await refundToWallet(null, ride.passenger_phone, advanceRefund, ride_id, `Advance refund (₹${advancePenalty} cancel penalty)`).catch(() => {});
      await db.query(
        "UPDATE rides SET advance_status=$1 WHERE id=$2",
        [advancePenalty >= advAmt ? 'forfeited' : (advancePenalty > 0 ? 'partial_refund' : 'refunded'), ride_id]
      ).catch(() => {});
      penalty = advancePenalty; // surface the advance penalty as the cancel penalty
    }
    await db.query(
      `INSERT INTO cancellations (ride_id, cancelled_by, reason, seconds_after_book, penalty_applied) VALUES ($1, $2, $3, $4, $5)`,
      [ride_id, cancelled_by, reason || '', secondsAfterBook, penalty]
    );
    // Socket: both apps need real-time cancel, FCM alone isn't enough when app is in foreground
    emitRideUpdate(ride_id, { status: 'cancelled', cancelled_by, penalty });
    clearRideCache(ride_id).catch(() => {});
    if (advAmt > 0 && ride.passenger_phone && advanceRefund > 0)
      sendFCM(ride.passenger_phone, '💸 Advance Refunded', `₹${advanceRefund} refunded to your wallet${advancePenalty > 0 ? ` (₹${advancePenalty} cancellation charge)` : ''}.`, { type: 'advance_refunded', ride_id: String(ride_id) }, { role: 'customer' }).catch(() => {});
    res.json({ success: true, penalty, message, advance_refund: advanceRefund, advance_penalty: advancePenalty });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// POST /api/rides/report-cancel — customer emergency-cancels a STARTED ride.
// The trip ends immediately, but the money (advance) is HELD, not auto-refunded:
// admin decides the penalty/refund within 2 days (a mid-trip cancel could be a
// genuine emergency or an abuse, so a human adjudicates).
router.post('/report-cancel', gUser, gOwn('phone'), async (req, res) => {
  const { ride_id, phone, reason } = req.body;
  try {
    const r = await db.query(
      `SELECT r.*, p.phone AS passenger_phone, u.phone AS driver_phone
       FROM rides r LEFT JOIN users p ON r.passenger_id = p.id LEFT JOIN users u ON r.driver_id = u.id
       WHERE r.id = $1`, [ride_id]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Ride not found' });
    const ride = r.rows[0];
    if (ride.passenger_phone !== phone) return res.status(403).json({ error: 'This ride is not yours' });
    if (ride.status !== 'started') return res.status(400).json({ error: 'Only an in-progress trip can be reported for emergency cancel' });

    const heldAdvance = parseFloat(ride.advance_amount || 0);
    // WHERE status='started' guard (not just the SELECT check above) so a
    // concurrent /complete landing in this exact window can't get stomped
    // back into 'cancelled' by a stale read.
    const upd = await db.query(
      "UPDATE rides SET status='cancelled', cancel_reason=$1, advance_status = CASE WHEN COALESCE(advance_amount,0) > 0 THEN 'held' ELSE advance_status END WHERE id=$2 AND status='started' RETURNING id",
      [`emergency_report: ${reason || 'unspecified'}`, ride_id]);
    if (!upd.rows[0]) return res.status(400).json({ error: 'This trip already finished — could not report it' });
    await db.query(
      `INSERT INTO ride_disputes (ride_id, customer_phone, driver_phone, reason, held_advance, fare, status)
       VALUES ($1,$2,$3,$4,$5,$6,'pending')`,
      [ride_id, ride.passenger_phone, ride.driver_phone, reason || '', heldAdvance, parseFloat(ride.fare || 0)]
    );

    emitRideUpdate(ride_id, { status: 'cancelled', cancelled_by: 'customer', reason: 'emergency_report' });
    clearRideCache(ride_id).catch(() => {});
    if (ride.driver_phone)
      sendFCM(ride.driver_phone, '⚠️ Trip Cancelled — Under Review', 'The customer reported an emergency and cancelled. Our team is reviewing; any due amount will be settled to your wallet.', { type: 'ride_cancelled', ride_id: String(ride_id) }, { channelId: 'ride_requests', role: 'driver' }).catch(() => {});
    const adminPhone = process.env.ADMIN_ALERT_PHONE;
    if (adminPhone) sendFCM(adminPhone, '🚨 Emergency Ride Report', `Ride ${ride_id} cancelled mid-trip. ₹${heldAdvance} held. Reason: ${reason || 'N/A'}. Review in admin.`, { type: 'health_alert', ride_id: String(ride_id) }, {}).catch(() => {});

    res.json({ success: true, message: 'Your report is under review. Any refund will be decided within 2 days.', held_advance: heldAdvance });
  } catch (err) { console.error('[rides] report-cancel', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// POST /api/rides/complete
// Accepts optional driver_lat/driver_lng for early-completion detection.
// If driver is >300m from drop point, marks early_completion=true and logs an incident.
router.post('/complete', gUser, gOwn('driver_phone'), async (req, res) => {
  const { ride_id, driver_phone, driver_lat, driver_lng, delivery_otp } = req.body;
  try {
    const rideRow = await db.query(
      `SELECT r.*, u.phone AS passenger_phone, d.phone AS dphone,
              fs.base_fare AS fs_base, fs.per_km_rate AS fs_pkr, fs.per_km_rate_t2 AS fs_pkr2,
              fs.per_km_rate_t3 AS fs_pkr3, fs.time_rate AS fs_time, fs.platform_fee AS fs_platfee,
              fs.min_fare AS fs_min, fs.night_multiplier AS fs_night, fs.night_start AS fs_ns, fs.night_end AS fs_ne
       FROM rides r
       JOIN users u ON r.passenger_id = u.id
       LEFT JOIN users d ON r.driver_id = d.id
       LEFT JOIN fare_settings fs ON fs.vehicle_type = r.ride_type
       WHERE r.id=$1 AND r.status='started'`, [ride_id]
    );
    if (!rideRow.rows[0]) {
      /* Already completed by this driver — the first answer was lost on a
         weak network and the driver tapped again. Answer like the first time
         (same fare) so the app moves on to payment instead of showing
         "not started" and leaving the driver stuck on a finished trip. */
      const done = await db.query(
        `SELECT r.fare, r.discount, r.payment_method, d.phone AS dphone
           FROM rides r LEFT JOIN users d ON r.driver_id = d.id
          WHERE r.id=$1 AND r.status='completed'`, [ride_id]).catch(() => ({ rows: [] }));
      const dr = done.rows[0];
      if (dr && (!driver_phone || dr.dphone === driver_phone)) {
        const net = Math.max(0, Math.round(parseFloat(dr.fare || 0) - parseFloat(dr.discount || 0)));
        console.log(`[complete] ${ride_id} by ${driver_phone} — already completed, repeat ok`);
        return res.json({ success: true, repeat: true, fare: net, payment_method: dr.payment_method,
          message: 'Trip complete!' });
      }
      return res.status(404).json({ error: 'Ride not found or not started' });
    }
    const ride = rideRow.rows[0];

    if (driver_phone && ride.dphone !== driver_phone)
      return res.status(403).json({ error: 'This ride does not belong to you' });

    // Parcel deliveries require the receiver's OTP before the drop counts as
    // complete — proves the package reached the right person, mirroring the
    // start_otp check at pickup.
    if (ride.is_parcel && ride.delivery_otp !== delivery_otp)
      return res.status(400).json({ error: 'Incorrect delivery OTP!' });

    // A parcel with a live RTO sub-flow must not be completed as a normal
    // delivery out from under it — the driver app's UI already hides the
    // delivery-OTP input in both states (renderParcelStartedControls), but
    // that's client-side only; this is the actual enforcement. Without it, a
    // direct /complete call while return_status='pending_decision' would
    // silently release full payment to the driver while the sender's
    // decision is still open, or while return_status='accepted' would
    // complete it as delivered when the sender explicitly asked for it back.
    if (ride.is_parcel && ride.return_status === 'pending_decision')
      return res.status(400).json({ error: "Still waiting on the sender's decision — can't confirm delivery yet." });
    if (ride.is_parcel && ride.return_status === 'awaiting_payment')
      return res.status(400).json({ error: "The sender asked for this package back and is paying for the return — can't confirm delivery." });
    if (ride.is_parcel && ride.return_status === 'accepted')
      return res.status(400).json({ error: 'The sender asked for this package back — confirm the return with the return OTP instead.' });
    // A reported delivery has its escrow frozen pending admin review — the
    // driver must not be able to release that money to themselves by simply
    // completing the ride while the complaint is open.
    if (ride.is_parcel && ride.payment_status === 'disputed')
      return res.status(400).json({ error: 'This delivery is under review by our team — payment is on hold. Contact support.' });

    // ── Recalculate actual fare using real trip duration ───────────────────────
    // Intercity fares are FIXED at booking (own long-distance model with day
    // allowance + night halts) — never run the city meter recalc on them, or a
    // multi-day trip's duration (17,280 min for 12 days) would balloon the fare.
    // Upfront fare: what the booking showed (+ agreed surge), plus overtime
    // only when the trip ran 15+ min past its estimate. See upfrontFinalFare.
    // (Before 8 Dec 2026 this re-ran the meter on actual time and the
    // completion-time night rate, and dropped any surge the customer accepted.)
    let finalFare = parseFloat(ride.fare);
    const finalPlatFee = parseFloat(ride.platform_fee || 0);
    if (!ride.is_intercity && !ride.is_parcel) {
      const actualDurMin = ride.trip_started_at ? (Date.now() - new Date(ride.trip_started_at).getTime()) / 60000 : null;
      const up = upfrontFinalFare(ride, ride.fs_time, ride.fs_night, actualDurMin);
      finalFare = up.fare;
      if (up.overtime_extra > 0) console.log(`[rides] overtime +₹${up.overtime_extra} ride=${ride_id} (${Math.round(actualDurMin)} min vs est ${ride.est_duration_min})`);
    }

    // ── Early completion detection ───────────────────────────
    let earlyCompletion = false;
    let distFromDrop = null;
    // 300m, lowered from 800m so it matches the driver-side warning. At 800m a
    // completion 300-400m short — the exact "dropped me at the chowk, not my
    // shop" complaint — was invisible to both the driver and the admin
    // incident log. Viable only because ride-time GPS is now
    // BestForNavigation (~5-10m) rather than Balanced (~100m).
    // Expect noticeably more early_completion incidents; that is the point.
    const EARLY_THRESHOLD_KM = 0.3;

    if (driver_lat && driver_lng && ride.drop_lat && ride.drop_lng) {
      distFromDrop = haversineKm(
        parseFloat(driver_lat), parseFloat(driver_lng),
        parseFloat(ride.drop_lat), parseFloat(ride.drop_lng)
      );
      if (distFromDrop > EARLY_THRESHOLD_KM) earlyCompletion = true;
    }

    const netFareSocket = Math.max(0, finalFare - parseFloat(ride.discount || 0));

    // State machine: DB update + socket + FCM for both parties
    await transitionRide(ride_id, 'completed', {
      extraFields: {
        ...(ride.is_parcel ? {} : { payment_status: 'pending' }),
        early_completion: earlyCompletion,
        driver_lat_at_complete: driver_lat || null,
        driver_lng_at_complete: driver_lng || null,
        // (learned as a drop point below, once the transition has succeeded)
        completion_dist_from_drop: distFromDrop,
        fare: finalFare,
        platform_fee: finalPlatFee,
        ...(ride.is_parcel ? { delivery_confirmed_at: new Date() } : {}),
      },
      socketData: { fare: netFareSocket, discount: parseFloat(ride.discount || 0), early_completion: earlyCompletion, platform_fee: finalPlatFee },
      custPhone:  ride.passenger_phone,
      drvPhone:   ride.dphone,
    });

    // Learn where this trip ACTUALLY ended as a known-good drop point. Same
    // engine as boarding points, different signal — the driver's position at
    // completion is by definition somewhere a vehicle could reach and stop.
    //
    // Which completions are worth learning from:
    //
    //  - Finished NEAR the booked drop (<=250m): the ordinary good case.
    //  - Finished FAR but FARTHER FROM PICKUP than the booked drop: the driver
    //    carried on past the pin, which happens precisely when the pin was an
    //    area centroid and the customer's real destination lay beyond it. That
    //    is the single most valuable point we can learn — it is where the
    //    customer actually wanted to go, and a vehicle demonstrably reached it.
    //  - Finished FAR but CLOSER TO PICKUP than the booked drop: stopped short.
    //    This is the failure the whole feature exists to prevent, and learning
    //    from it would teach the system to recommend the bad spot to the next
    //    customer, entrenching it.
    //
    // Distance alone cannot tell the last two apart — both are simply "far from
    // the drop". Comparing against the PICKUP is what separates "went beyond"
    // from "gave up early". An earlier version only kept the <=250m case and so
    // silently discarded the best data of the three.
    if (driver_lat != null && driver_lng != null) {
      let learn = distFromDrop == null || distFromDrop <= 0.25;
      if (!learn && ride.pickup_lat && ride.pickup_lng && ride.drop_lat && ride.drop_lng) {
        const pickToEnd  = haversineKm(parseFloat(ride.pickup_lat), parseFloat(ride.pickup_lng),
                                       parseFloat(driver_lat),      parseFloat(driver_lng));
        const pickToDrop = haversineKm(parseFloat(ride.pickup_lat), parseFloat(ride.pickup_lng),
                                       parseFloat(ride.drop_lat),   parseFloat(ride.drop_lng));
        learn = pickToEnd > pickToDrop;   // went beyond, not stopped short
      }
      if (learn) recordSuccessfulDrop(driver_lat, driver_lng).catch(() => {});
    }

    // Parcel: the sender already paid in full at booking (held in escrow,
    // rides.payment_status='escrowed') — release it to the driver's wallet
    // right now instead of making them wait on a "customer is paying"
    // screen. Reuses the exact same commission-calc/wallet-credit/cashback/
    // socket logic as a normal ride's wallet payment (completeRidePayment is
    // what routes/wallet.js's /pay already calls) — since payment_status is
    // 'escrowed' (not 'completed'), this won't hit its idempotency guard.
    let parcelSettlement = null;
    if (ride.is_parcel) {
      parcelSettlement = await completeRidePayment({ ride_id, payment_method: ride.payment_method, phone: ride.passenger_phone })
        .catch(e => { console.error('[parcel] escrow release failed:', e.message); return null; });
    }

    const fare = netFareSocket;
    const paymentMethod = ride.payment_method;
    res.json({
      success: true,
      fare,
      payment_method: paymentMethod,
      early_completion: earlyCompletion,
      dist_from_drop: distFromDrop ? distFromDrop.toFixed(2) : null,
      message: earlyCompletion
        ? `⚠️ Trip completed — you were ${(distFromDrop||0).toFixed(1)}km away from the drop point. Customer has been notified.`
        : (ride.is_parcel ? 'Delivery confirmed — payment released to your wallet!' : 'Trip complete! Waiting for customer payment.'),
      ...(parcelSettlement ? { commission_amount: parcelSettlement.commission_amount, earned: parcelSettlement.driver_earning } : {}),
    });

    // post-complete async work
    try {
      if (ride.driver_id) {
        const drvPhone = await db.query('SELECT phone FROM users WHERE id=$1', [ride.driver_id]);
        if (drvPhone.rows[0]) {
          await db.query(`INSERT INTO driver_metrics (phone, idle_since) VALUES ($1, NOW()) ON CONFLICT (phone) DO UPDATE SET idle_since=NOW()`, [drvPhone.rows[0].phone]).catch(() => {});
          creditPeakBonusIfApplicable(drvPhone.rows[0].phone, ride_id).catch(() => {});
        }
      }

      // Log incident for early completion
      if (earlyCompletion) {
        await db.query(
          `INSERT INTO ride_incidents (ride_id, incident_type, detected_by, driver_id, customer_id, metadata)
           VALUES ($1,'early_completion','system',$2,$3,$4)`,
          [ride_id, ride.driver_id, ride.passenger_id,
           JSON.stringify({ dist_km: distFromDrop, driver_lat, driver_lng, drop_lat: ride.drop_lat, drop_lng: ride.drop_lng })]
        ).catch((e) => { console.error('ride_incidents insert failed:', e.message); });

        // Alert customer about early completion
        sendFCM(ride.passenger_phone,
          '⚠️ Driver dropped you at the wrong location!',
          `Your driver was ${(distFromDrop||0).toFixed(1)}km from the drop point when the trip was completed.`,
          { type: 'early_completion_alert', ride_id: String(ride_id) },
          { role: 'customer' }
        ).catch(() => {});

        // Warn driver
        sendFCM(ride.dphone,
          '⚠️ Early Trip Completion Detected',
          `You completed ride ${shortRideId(ride_id)} ${(distFromDrop||0).toFixed(1)}km away from the drop location. This is against platform policy.`,
          { type: 'early_completion_warning', ride_id: String(ride_id) },
          { channelId: 'ride_requests', role: 'driver' }
        ).catch(() => {});

        // Strike the driver
        await db.query(
          `UPDATE driver_metrics SET strike_count = COALESCE(strike_count,0)+1 WHERE phone=$1`, [ride.dphone]
        ).catch(() => {});
      }
    } catch (_e) {}
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// Core payment-completion logic (commission, driver crediting, socket notify,
// cashback) — extracted so wallet.js's /pay can call it directly and
// synchronously right after deducting the customer's wallet, instead of
// relying on the customer app to make a separate best-effort follow-up call
// that can be silently lost if the app backgrounds right after paying.
async function completeRidePayment({ ride_id, payment_method, phone }) {
  const rideRes = await db.query(
    `SELECT r.*, fs.commission_rate, fs.intercity_commission_rate, u.phone AS driver_phone FROM rides r
     LEFT JOIN fare_settings fs ON fs.vehicle_type = r.ride_type
     LEFT JOIN users u ON u.id = r.driver_id
     WHERE r.id = $1`, [ride_id]
  );
  if (rideRes.rows.length === 0) return { success: false, message: 'Ride not found' };
  const ride = rideRes.rows[0];
  const fare = Math.max(0, parseFloat(ride.fare) - parseFloat(ride.discount || 0));
  // Intercity fares are large (₹5k+) — lower commission % keeps drivers motivated
  const commRate = ride.is_intercity
    ? parseFloat(ride.intercity_commission_rate || 10) / 100
    : parseFloat(ride.commission_rate || 15) / 100;
  const normalCommission = Math.round(fare * commRate * 100) / 100;

  // Idempotency: if already completed, just re-emit the socket so the driver gets notified
  if (ride.payment_status === 'completed') {
    emitToRoom('ride_' + ride_id, 'paymentConfirmed', { ride_id, status: 'completed', payment_method: ride.payment_method, cashbacks: [] });
    return { success: true, status: 'completed', already_done: true };
  }

  // Subscription check — commission = 0 if driver has an active ride pack
  const { commission } = await useSubscriptionIfActive(ride.driver_phone, ride_id, 'standard', normalCommission);

  if (payment_method === 'cash') {
    /* Wahi jodi, wahi niyam: dono likhaai saath, ya ek bhi nahi.

       Yahi wo raasta hai jo grahak ke "Cash" button se chalta hai. Pehle
       UPDATE chal jaata tha aur INSERT phat jaata tha (unique index tha hi
       nahi), aur poora function wahin gir jaata tha - to neeche ka socket
       ping aur `return { success: true }` kabhi nahi chalte. Grahak ko laal
       me "Could not record your cash payment" dikhta tha, jabki ride par
       'cash_pending' likha ja chuka hota tha. */
    const cq = await db.connect();
    try {
      await cq.query('BEGIN');
      await cq.query(`UPDATE rides SET payment_method = 'cash', payment_status = 'cash_pending' WHERE id = $1`, [ride_id]);
      await cq.query(
        `INSERT INTO driver_commissions (driver_phone, ride_id, fare, commission, payment_method, status)
         SELECT u.phone, $1, $2, $3, 'cash', 'pending'
         FROM rides r JOIN users u ON r.driver_id = u.id WHERE r.id = $1
         ON CONFLICT (ride_id) DO NOTHING`,
        [ride_id, fare, commission]
      );
      await cq.query('COMMIT');
    } catch (e) {
      await cq.query('ROLLBACK').catch(() => {});
      cq.release();
      console.error('[rides] cash likhaai phati:', e.message);
      return { success: false, message: 'Could not record this payment. Please try again.' };
    }
    cq.release();
    // Customer gets a socket ping to show "give cash to driver" UI
    emitToRoom('ride_' + ride_id, 'paymentConfirmed', { ride_id, status: 'cash_pending', payment_method: 'cash' });
    return { success: true, status: 'cash_pending', message: 'Driver ko cash do!' };
  }

  const payClient = await db.connect();
  let drPhone = null;
    let driverEarning = 0, autoDeduct = 0, actualCredit = 0;
    try {
      await payClient.query('BEGIN');

      // If switching from cash_pending → digital, remove the pending cash commission
      if (ride.payment_status === 'cash_pending') {
        await payClient.query(
          `DELETE FROM driver_commissions WHERE ride_id=$1 AND status='pending' AND payment_method='cash'`,
          [ride_id]
        );
      }

      // Atomic idempotency: only update rides that are not yet 'completed'; returns 0 rows if a
      // concurrent request already completed it — prevents double commission insertion.
      // For an advance ride the platform holds advance + this digital remaining =
      // full fare, keeps commission, credits driver (fare - commission) below —
      // same as any digital ride, so just mark the advance settled here.
      const rideUpdate = await payClient.query(
        `UPDATE rides SET payment_method=$1, payment_status='completed', commission_amount=$2, commission_status='collected',
           advance_status = CASE WHEN COALESCE(advance_amount,0) > 0 THEN 'settled' ELSE advance_status END
         WHERE id=$3 AND payment_status != 'completed' RETURNING id`,
        [payment_method, commission, ride_id]
      );
      if (!rideUpdate.rows[0]) {
        await payClient.query('ROLLBACK');
        payClient.release();
        emitToRoom('ride_' + ride_id, 'paymentConfirmed', { ride_id, status: 'completed', payment_method, cashbacks: [] });
        return { success: true, status: 'completed', already_done: true };
      }
      const commRow = await payClient.query(
        `INSERT INTO driver_commissions (driver_phone, ride_id, fare, commission, payment_method, status)
         SELECT u.phone, $1, $2, $3, $4, 'collected'
         FROM rides r JOIN users u ON r.driver_id = u.id WHERE r.id = $1
         ON CONFLICT (ride_id) DO NOTHING RETURNING driver_phone`,
        [ride_id, fare, commission, payment_method]
      );

      drPhone = commRow.rows[0]?.driver_phone;
      if (drPhone) {
        const drInfo = await payClient.query(
          `SELECT u.id, COALESCE(w.pending_commission, 0) as pending_commission
           FROM users u LEFT JOIN driver_wallet w ON w.driver_id = u.id WHERE u.phone = $1`, [drPhone]
        );
        if (drInfo.rows[0]) {
          const driverId = drInfo.rows[0].id;
          const pendingCashComm = parseFloat(drInfo.rows[0].pending_commission || 0);
          driverEarning = Math.round((fare - commission) * 100) / 100;
          autoDeduct = Math.min(pendingCashComm, driverEarning);
          actualCredit = Math.round((driverEarning - autoDeduct) * 100) / 100;

          await payClient.query(
            `INSERT INTO driver_wallet (driver_id, balance, total_earned, pending_commission) VALUES ($1, $2, $3, 0)
             ON CONFLICT (driver_id) DO UPDATE SET
               balance = driver_wallet.balance + $2,
               total_earned = driver_wallet.total_earned + $3,
               pending_commission = GREATEST(0, COALESCE(driver_wallet.pending_commission, 0) - $4)`,
            [driverId, actualCredit, driverEarning, autoDeduct]
          );

          if (autoDeduct > 0) {
            await payClient.query(`UPDATE driver_commissions SET status = 'auto_settled' WHERE driver_phone = $1 AND status = 'cash_owed'`, [drPhone]);
          }

          // Ledger lines for the driver's wallet history. This path credits
          // driver_wallet with its own raw SQL rather than going through
          // creditDriverWallet, so it has to log its own — otherwise the
          // MAIN earning path (every completed ride and parcel delivery)
          // would be the one thing missing from the statement.
          // The gross earning and any auto-deducted cash commission are
          // logged as separate lines so the net credit is explainable
          // instead of looking like an unexplained short payment.
          await logDriverTxn(payClient, drPhone, 'credit', driverEarning,
            ride.is_parcel ? 'Parcel delivery earning' : 'Ride earning', ride_id);
          if (autoDeduct > 0) {
            await logDriverTxn(payClient, drPhone, 'debit', autoDeduct,
              'Pending cash commission deducted', ride_id);
          }
        }
      }

      await payClient.query('COMMIT');
    } catch (_e) {
      await payClient.query('ROLLBACK').catch(() => {});
      throw _e;
    } finally {
      payClient.release();
    }

    if (drPhone) {
      if (autoDeduct > 0) {
        sendFCM(drPhone, '💰 Earning Credited', `₹${actualCredit.toFixed(0)} added to your wallet! (₹${autoDeduct.toFixed(0)} pending commission deducted)`, { type: 'earning_credited', amount: String(actualCredit), commission_deducted: String(autoDeduct) }, { role: 'driver' }).catch(() => {});
      } else {
        sendFCM(drPhone, '💰 Earning Credited', `₹${driverEarning.toFixed(0)} added to your wallet!`, { type: 'earning_credited', amount: String(driverEarning) }, { role: 'driver' }).catch(() => {});
      }
    }

    let cashbacks = [];
    try {
      const u = await db.query('SELECT id FROM users WHERE phone=$1', [phone]);
      if (u.rows[0]) {
        cashbacks = await processCashback(u.rows[0].id, phone, ride_id, fare, payment_method);
        maybeGrantReferralReward(u.rows[0].id).catch(() => {});
      }
    } catch (_e) {}

    // Partner share of this ride's commission. `commission` is post-subscription,
    // so a driver on a ride pack pays nothing and their partner earns nothing —
    // 60% of zero. Idempotent by unique index, so the retry paths above cannot
    // double-pay, and it never throws: a partner-ledger problem must not undo
    // a driver's settlement.
    accruePartnerEarnings(ride_id, commission).catch(() => {});

  // Socket: customer's payment screen listens for this instead of polling
  emitToRoom('ride_' + ride_id, 'paymentConfirmed', { ride_id, status: 'completed', payment_method, cashbacks });
  // Activate any pre-assigned ride this driver has queued (fire-and-forget)
  if (drPhone) activateQueuedRide(drPhone).catch(() => {});
  return { success: true, status: 'completed', message: 'Payment complete!', cashbacks, commission_amount: commission, driver_earning: driverEarning };
}

// POST /api/rides/payment-complete
router.post('/payment-complete', gUser, gRide('ride_id'), async (req, res) => {
  try {
    const result = await completeRidePayment(req.body);
    res.json(result);
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// POST /api/rides/cash-confirm
router.post('/cash-confirm', gUser, gOwn('phone'), async (req, res) => {
  const { ride_id, phone, payment_method } = req.body;
  const method = payment_method === 'upi_direct' ? 'upi' : 'cash';
  try {
    const rideRes = await db.query(
      `SELECT r.*, u.phone AS driver_phone, fs.commission_rate, fs.intercity_commission_rate FROM rides r
       JOIN users u ON r.driver_id = u.id
       LEFT JOIN fare_settings fs ON fs.vehicle_type = r.ride_type
       WHERE r.id = $1 AND r.status = 'completed'`,
      [ride_id]
    );
    if (!rideRes.rows[0]) return res.status(404).json({ error: 'Ride not found or not yet completed' });
    if (rideRes.rows[0].driver_phone !== phone)
      return res.status(403).json({ error: 'This ride does not belong to you' });
    if (rideRes.rows[0].payment_status === 'completed')
      return res.json({ success: true, message: 'Payment already confirmed' });
    const fare = Math.max(0, parseFloat(rideRes.rows[0].fare) - parseFloat(rideRes.rows[0].discount || 0));
    const commRate = rideRes.rows[0].is_intercity
      ? parseFloat(rideRes.rows[0].intercity_commission_rate || 10) / 100
      : parseFloat(rideRes.rows[0].commission_rate || 15) / 100;
    const normalCommission = Math.round(fare * commRate * 100) / 100;
    // Subscription check
    const { commission } = await useSubscriptionIfActive(phone, ride_id, 'standard', normalCommission);

    const advanceAmt = parseFloat(rideRes.rows[0].advance_amount || 0);
    /* Ride ko 'paid' likhna aur commission darj karna - dono saath, ya dono
       nahi.

       Ye do alag likhaai thi, bina kisi transaction ke. Naapa gaya: pehli
       chal jaati thi aur doosri phat jaati thi (ON CONFLICT (ride_id) ke liye
       zaroori unique index table par tha hi nahi), aur pehli likhi hui reh
       jaati thi. Nateeja: ride paid, commission ki pankti nadaarad, driver ke
       "due" me kuch nahi juda - aur agli baar /cash-confirm apne hi
       "payment_status already completed" wale darwaze se laut jaata tha, to
       wo commission phir kabhi darj nahi ho sakti thi. 77 rides is haal me
       hain, Rs 2156 ka commission.

       Index ab lag chuka hai, par asli sabak ye hai ki paise ki do likhaai ko
       ek saath bandhna chahiye tha. Ab agar aage kabhi doosri phati, to pehli
       bhi palat jayegi aur ride 'unpaid' rahegi - jise driver dobara confirm
       kar sakta hai. Aadha likha hua reh jaana sabse bura nateeja hai. */
    const cc = await db.connect();
    try {
      await cc.query('BEGIN');
      await cc.query(`UPDATE rides SET payment_status = 'completed', payment_method = $1, commission_amount = $2 WHERE id = $3`, [method, commission, ride_id]);
      await cc.query(
        advanceAmt > 0
          ? `INSERT INTO driver_commissions (driver_phone, ride_id, fare, commission, payment_method, status)
             VALUES ($1, $2, $3, $4, $5, 'advance_settled')
             ON CONFLICT (ride_id) DO UPDATE SET status = 'advance_settled', commission = $4, payment_method = $5`
          : `INSERT INTO driver_commissions (driver_phone, ride_id, fare, commission, payment_method, status)
             VALUES ($1, $2, $3, $4, $5, 'cash_owed')
             ON CONFLICT (ride_id) DO UPDATE SET status = 'cash_owed', commission = $4, payment_method = $5`,
        [phone, ride_id, fare, commission, method]);
      await cc.query('COMMIT');
    } catch (e) {
      await cc.query('ROLLBACK').catch(() => {});
      cc.release();
      console.error('[rides] cash-confirm likhaai phati:', e.message);
      return res.status(500).json({ error: 'Could not record this payment. Please try Confirm again.' });
    }
    cc.release();

    /* Grahak ko khabar YAHAN, paise likhte hi - neeche wale hisaab-kitaab ke
       baad nahi.

       Ye sandesh function ke ant me pada tha, driver ke wallet, uske pending
       commission aur teen FCM ke BAAD. Naapa gaya: beech me INSERT phat jaata
       tha, aur us throw ke saath ye sandesh bhi kabhi nahi chalta - grahak ki
       screen "pay karo" par hi khadi reh jaati thi jabki ride paid ho chuki
       thi. Wahi shikayat aayi thi.

       Grahak ki screen ka driver ke commission ke hisaab par nirbhar hona
       waise bhi galat tha. Ride paid darj ho gayi - use turant bata do. Ant
       wala sandesh apni jagah rehta hai (cashbacks ke saath); do baar ek hi
       socket ping se kuch nahi bigadta, chhoot jaane se bigadta hai. */
    emitToRoom('ride_' + ride_id, 'paymentConfirmed',
      { ride_id, status: 'completed', payment_method: method, cashbacks: [] });

    let totalPending = 0;
    if (advanceAmt > 0) {
      // Advance ride: the platform already holds the 1/3 advance online, so it
      // takes its commission from THERE — the driver owes nothing and instead
      // gets (advance - commission) credited to their wallet. Driver already
      // holds the remaining (fare - advance) in cash. Net = fare - commission,
      // with ZERO cash-commission debt.
      const driverCredit = Math.max(0, Math.round((advanceAmt - commission) * 100) / 100);
      // Commission ki pankti uper wale transaction me hi ride ke saath likhi
      // ja chuki hai - yahan dobara likhna ek hi baat do jagah rakhna hota.
      const drv = await db.query('SELECT id FROM users WHERE phone=$1', [phone]);
      if (drv.rows[0]) {
        await db.query('INSERT INTO driver_wallet (driver_id) VALUES ($1) ON CONFLICT (driver_id) DO NOTHING', [drv.rows[0].id]);
        await db.query('UPDATE driver_wallet SET balance = balance + $1, total_earned = total_earned + $1 WHERE driver_id = $2', [driverCredit, drv.rows[0].id]);
      }
      await db.query("UPDATE rides SET advance_status='settled' WHERE id=$1", [ride_id]).catch(() => {});
      sendFCM(phone, '✅ Trip Settled', `₹${driverCredit.toFixed(0)} credited to your wallet (commission already covered by the advance — nothing due).`, { type: 'advance_settled', ride_id: String(ride_id) }, { role: 'driver' }).catch(() => {});
    } else {
      // Normal cash ride: driver owes the commission until they clear it in-app.
      // Commission ki pankti uper wale transaction me hi ride ke saath likhi
      // ja chuki hai - yahan dobara likhna ek hi baat do jagah rakhna hota.
      if (commission > 0) {
        const driverUser = await db.query('SELECT id FROM users WHERE phone=$1', [phone]);
        if (driverUser.rows[0]) {
          await db.query(`INSERT INTO driver_wallet (driver_id) VALUES ($1) ON CONFLICT (driver_id) DO NOTHING`, [driverUser.rows[0].id]);
        }
        const walletRes = await db.query(
          `UPDATE driver_wallet SET pending_commission = COALESCE(pending_commission, 0) + $1
           WHERE driver_id = (SELECT id FROM users WHERE phone = $2) RETURNING pending_commission`,
          [commission, phone]
        );
        totalPending = parseFloat(walletRes.rows[0]?.pending_commission || 0);
        // Nothing here blocks the driver, and nothing should. Crossing the
        // limit sends a WARNING; whether an account is actually suspended or
        // blocked stays a decision an admin makes by hand, from the panel.
        //
        // The warning fires only on the ride that CROSSES ₹300, not on every
        // ride after it — a driver who owes ₹900 should not be told off three
        // times a day, or they stop reading the notifications that matter.
        const before = totalPending - commission;
        const crossedLimit = before < COMMISSION_WARN_LIMIT && totalPending >= COMMISSION_WARN_LIMIT;
        if (crossedLimit) {
          sendFCM(phone, '⚠️ Commission Due — Please Clear It',
            `You now owe ₹${totalPending.toFixed(0)} in commission. Please pay it in the app soon — accounts with unpaid commission can be suspended or blocked.`,
            { type: 'commission_due', pending_commission: String(totalPending) }, { role: 'driver' }).catch(() => {});
        } else {
          sendFCM(phone, '💰 Commission Due', `₹${commission.toFixed(0)} commission due. Total pending: ₹${totalPending.toFixed(0)}. Pay in app.`, { type: 'commission_due', pending_commission: String(totalPending) }, { role: 'driver' }).catch(() => {});
        }
      }
    }
    // Cashback for customer (cash/upi rides still earn ride-count cashbacks, not wallet bonus)
    let cashbacks = [];
    try {
      const passengerRes = await db.query(`SELECT passenger_id FROM rides WHERE id=$1`, [ride_id]);
      if (passengerRes.rows[0]) {
        const custUser = await db.query(`SELECT id, phone FROM users WHERE id=$1`, [passengerRes.rows[0].passenger_id]);
        if (custUser.rows[0]) {
          cashbacks = await processCashback(custUser.rows[0].id, custUser.rows[0].phone, ride_id, fare, method);
          maybeGrantReferralReward(custUser.rows[0].id).catch(() => {});
        }
      }
    } catch (_e) {}

    // The cash/UPI settlement path — the second of the two places a ride
    // finishes paying. Missing this one would silently halve the programme.
    accruePartnerEarnings(ride_id, commission).catch(() => {});
    // Notify customer's payment screen via socket so it can advance to post-ride without polling.
    // No FCM push for this event by design — the customer app's own
    // reconciliation (cold-launch restore + AppState resume, which check
    // payment_status directly) is the durable fallback if this socket event
    // is missed, so no OS-level push is needed here.
    emitToRoom('ride_' + ride_id, 'paymentConfirmed', { ride_id, status: 'completed', payment_method: method, cashbacks });
    res.json({ success: true, message: 'Payment confirmed!', pending_commission: totalPending, cashbacks, fare, commission_amount: commission });
    // Activate any pre-assigned ride this driver has queued (fire-and-forget)
    activateQueuedRide(phone).catch(() => {});
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// POST /api/rides/payment-not-received
// Driver calls this within 10 min of trip completion when cash customer refuses/runs.
// Auto-creates incident, penalizes customer trust_score.
router.post('/payment-not-received', gUser, gOwn('driver_phone'), async (req, res) => {
  const { ride_id, driver_phone } = req.body;
  if (!ride_id || !driver_phone) return res.status(400).json({ error: 'ride_id and driver_phone required' });
  try {
    const rideRes = await db.query(
      `SELECT r.*, u.phone AS passenger_phone, u.id AS passenger_id_val,
              d.phone AS dphone, d.id AS driver_id_val,
              u.name AS passenger_name, d.name AS driver_name
       FROM rides r
       JOIN users u ON r.passenger_id = u.id
       JOIN users d ON r.driver_id = d.id
       WHERE r.id=$1 AND d.phone=$2`, [ride_id, driver_phone]
    );
    if (!rideRes.rows[0]) return res.status(404).json({ error: 'Ride not found or does not belong to you' });
    const ride = rideRes.rows[0];
    const netFareDisplay = Math.max(0, parseFloat(ride.fare || 0) - parseFloat(ride.discount || 0));

    if (!['completed', 'cash_pending'].includes(ride.status))
      return res.status(400).json({ error: 'Ride not yet completed' });
    if (ride.payment_not_received)
      return res.status(409).json({ error: 'This has already been reported' });

    // Only allow within 10 minutes of completion
    const minsSinceComplete = (Date.now() - new Date(ride.completed_at || ride.created_at).getTime()) / 60000;
    if (minsSinceComplete > 10)
      return res.status(400).json({ error: 'Payment not received can only be reported within 10 minutes of completion' });

    // Mark ride
    await db.query(
      `UPDATE rides SET payment_not_received=true, payment_status='disputed' WHERE id=$1`, [ride_id]
    );

    // Log incident
    await db.query(
      `INSERT INTO ride_incidents(ride_id,incident_type,detected_by,driver_id,customer_id,metadata)
       VALUES($1,'payment_skipped','driver',$2,$3,$4)`,
      [ride_id, ride.driver_id_val, ride.passenger_id_val,
       JSON.stringify({ fare: netFareDisplay, full_fare: ride.fare, discount: ride.discount || 0, payment_method: ride.payment_method })]
    ).catch(() => {});

    // Penalize customer trust score
    await db.query(
      `UPDATE users SET trust_score = GREATEST(0, COALESCE(trust_score,100) - 25) WHERE id=$1`, [ride.passenger_id_val]
    ).catch(() => {});
    const skipCountRes = await db.query(
      `SELECT COUNT(*) AS cnt FROM ride_incidents WHERE customer_id=$1 AND incident_type='payment_skipped'`,
      [ride.passenger_id_val]
    ).catch(() => ({ rows: [{ cnt: 0 }] }));
    const totalSkips = parseInt(skipCountRes.rows[0]?.cnt || 0);


    // FCM to customer — warning
    sendFCM(ride.passenger_phone,
      '⚠️ Payment Issue Reported',
      `Driver reported that you did not pay ₹${netFareDisplay} cash for ride ${shortRideId(ride_id)}. Please contact support.`,
      { type: 'payment_dispute', ride_id: String(ride_id) },
      { role: 'customer' }
    ).catch(() => {});

    res.json({
      success: true,
      message: 'Payment not received report submitted. Admin will review.',
      customer_trust_score_deducted: 25,
      customer_skips_total: totalSkips,
    });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// POST /api/rides/rate
router.post('/rate', gUser, gRide('ride_id'), async (req, res) => {
  /* `tip` is still accepted off the body and deliberately ignored. Installed
     apps that have not taken the update yet keep sending it, and rejecting the
     whole request over a field we no longer honour would cost those riders
     their rating too. */
  const { ride_id, rating, review } = req.body;
  try {
    // Was it rated before? A second rating (re-asked screen, or a change from
    // Trips) updates the ride but must not ping the driver a second time.
    const before = await db.query('SELECT rating FROM rides WHERE id = $1', [ride_id]);
    const firstTime = before.rows[0]?.rating == null;
    await db.query(`UPDATE rides SET rating = $1, review = $2 WHERE id = $3`, [rating, review || null, ride_id]);
    const rideData = await db.query(`SELECT driver_id FROM rides WHERE id = $1`, [ride_id]);
    if (rideData.rows[0]?.driver_id) {
      await db.query(
        `UPDATE drivers SET rating = (SELECT ROUND(AVG(rating)::numeric, 1) FROM rides WHERE driver_id = $1 AND rating IS NOT NULL) WHERE id = $1`,
        [rideData.rows[0].driver_id]
      );

      /* Driver ko batao ki uska rating aa gaya - app ke ANDAR, phone ki
         notification tray par nahi.

         Ab tak rating chup-chaap uske average me jud jaati thi aur use pata hi
         nahi chalta tha ki kis ride par kya mila. "Came late" padh kar hi wo
         agli baar jaldi nikalta hai; gir-te hue average se koi kuch nahi
         seekhta.

         Push (FCM) jaan-boojh kar nahi. Rating ek khabar hai, bulawa nahi -
         uske liye driver ka phone bajana uski agli ride me khalal daalna hai,
         aur jo push sach me zaroori hain (nayi ride, commission) unki keemat
         girana hai. Ye notifications table me jaati hai, jise driver app har
         30 second me /api/notifications/latest se poochhta hai aur jo uske
         notification centre me bani rehti hai.

         user_phone wala roop, kyoki app usi ko padhta hai (GET /notifications
         me `target = $1 OR user_phone = $1`).

         Chuni hui baatein saath jaati hain - wahi asli sandesh hain; ank sirf
         ye batata hai ki kitna, kyu nahi.

         Angrezi me, waise hi jaise admin ke sandesh - ye text server par jama
         hota hai, to driver ke bhasha-toggle ke saath badal nahi sakta.

         Fire-and-forget: rating pehle hi darj ho chuki hai, aur ek soochna
         chook jaane par use palatna nahi chahiye. */
      const nStars = Math.max(0, Math.min(5, parseInt(rating, 10) || 0));
      if (nStars > 0 && firstTime) {
        const drv = await db.query('SELECT phone FROM users WHERE id = $1', [rideData.rows[0].driver_id]);
        const drPhone = drv.rows[0]?.phone;
        if (drPhone) {
          const said = String(review || '').trim();
          db.query(
            `INSERT INTO notifications (user_phone, title, body, type, created_at)
             VALUES ($1, $2, $3, 'ride_rated', NOW())`,
            [drPhone,
             (nStars >= 4 ? '⭐ ' : '') + nStars + '-star rating from your rider',
             said ? 'They said: ' + said
                  : (nStars >= 4 ? 'Nice work - keep it up.' : 'Tap to see this trip.')]
          ).catch((e) => console.error('[rides] rating notification:', e.message));
        }
      }
    }
    /* TIPPING IS GONE — removed 2026-08-20, deliberately and not as a bug fix.

       The rating screen offered ₹10/20/50 and this endpoint credited it to the
       driver's wallet, from where it could be withdrawn. Nothing ever charged
       the rider: no wallet debit, nothing added to the cash or UPI they handed
       over. So every tip paid a driver with money the platform had never
       collected, and Sppero covered the difference on every single one.

       Capping the amount only slowed that down. The feature could not stay
       until the rider is actually charged, so it comes out.

       Tips already credited are left alone. That money is in drivers' wallets
       and some of it has been paid out; taking it back after the fact would be
       the wrong way to fix a mistake that was never theirs. */
    res.json({ success: true });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// GET /api/rides/driver-eta — nearest available driver per vehicle type from pickup point
router.get('/driver-eta', async (req, res) => {
  const { pickup_lat, pickup_lng } = req.query;
  if (!pickup_lat || !pickup_lng) return res.status(400).json({ error: 'pickup_lat and pickup_lng required' });
  const lat = parseFloat(pickup_lat);
  const lng = parseFloat(pickup_lng);
  if (isNaN(lat) || isNaN(lng)) return res.status(400).json({ error: 'Invalid coordinates' });

  const AVG_SPEED_KMH = { bike: 20, auto: 16, car: 22, car_7: 21, eriksha: 15, green_bike: 18, electric_auto: 16, luxury: 25 };

  try {
    const drRes = await db.query(
      `SELECT CASE WHEN d.vehicle_type = 'ultra_luxury' THEN 'luxury' ELSE d.vehicle_type END AS vehicle_type,
              dl.lat, dl.lng, dl.updated_at
       FROM drivers d
       JOIN users u ON d.id = u.id
       LEFT JOIN driver_locations dl ON dl.phone = u.phone
       WHERE d.is_online = true
         AND d.verification_status = 'approved'
         AND NOT EXISTS (
           SELECT 1 FROM rides r2
           WHERE r2.driver_id = d.id AND r2.status IN ('matched','arrived','started') AND r2.parcel_parked_at IS NULL
         )`
    );

    const nearest = {};
    const LOC_STALE_MS = 15 * 60 * 1000;
    const nowMs = Date.now();
    for (const dr of drRes.rows) {
      const locFresh = dr.lat && dr.lng && dr.updated_at &&
        (nowMs - new Date(dr.updated_at).getTime()) < LOC_STALE_MS;

      if (locFresh) {
        const dist = haversineKm(lat, lng, parseFloat(dr.lat), parseFloat(dr.lng));
        if (dist > 20) continue;
        const prev = nearest[dr.vehicle_type];
        // real location always wins over a placeholder
        if (!prev || prev.dist_km === null || dist < prev.dist_km) {
          const speed = AVG_SPEED_KMH[dr.vehicle_type] || 20;
          nearest[dr.vehicle_type] = {
            dist_km: Math.round(dist * 10) / 10,
            eta_min: Math.max(1, Math.round((dist / speed) * 60) + 1),
            _rawEta: Math.max(1, Math.round((dist / speed) * 60) + 1),
          };
        }
      } else if (!nearest[dr.vehicle_type]) {
        // Driver online but location unknown/stale — mark available without ETA
        nearest[dr.vehicle_type] = { dist_km: null, eta_min: null };
      }
    }

    // A bigger vehicle also serves the smaller request (car_7 → car,
    // ultra_luxury → luxury), and the dispatcher really does broadcast those
    // drivers. So the smaller tab must count them as available too — otherwise
    // the customer sees "no driver" on 5 Seater while a 7-seater sitting round
    // the corner would in fact have been offered the ride.
    // Only fills a gap or a genuinely nearer driver; never worsens a real one.
    for (const [bigger, smaller] of Object.entries(VEHICLE_UPGRADES)) {
      const up = nearest[bigger];
      if (!up) continue;
      const cur = nearest[smaller];
      const upIsBetter = !cur || cur.dist_km === null ||
        (up.dist_km !== null && up.dist_km < cur.dist_km);
      if (upIsBetter) nearest[smaller] = { ...up };
    }

    // Apply dynamic ETA correction factors per zone
    const geocell = _etaGeoCell(lat, lng);
    const vehicleTypes = Object.keys(nearest);
    if (vehicleTypes.length > 0) {
      const corrRes = await db.query(
        `SELECT vehicle_type, correction_factor FROM eta_zone_corrections
         WHERE geocell=$1 AND vehicle_type = ANY($2::text[]) AND sample_count >= 3`,
        [geocell, vehicleTypes]
      ).catch(() => ({ rows: [] }));
      for (const row of corrRes.rows) {
        if (nearest[row.vehicle_type]) {
          const raw = nearest[row.vehicle_type]._rawEta;
          const factor = parseFloat(row.correction_factor);
          nearest[row.vehicle_type].eta_min = Math.max(1, Math.round(raw * factor));
          nearest[row.vehicle_type].eta_corrected = true;
        }
      }
      for (const vt of vehicleTypes) delete nearest[vt]._rawEta;
    }

    res.json({ eta: nearest });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// GET /api/rides/nearby-drivers — available driver positions near a point (for map display)
router.get('/nearby-drivers', async (req, res) => {
  const { lat, lng } = req.query;
  if (!lat || !lng) return res.status(400).json({ error: 'lat and lng required' });
  const clat = parseFloat(lat), clng = parseFloat(lng);
  if (isNaN(clat) || isNaN(clng)) return res.status(400).json({ error: 'Invalid coordinates' });
  try {
    const drRes = await db.query(
      `SELECT CASE WHEN d.vehicle_type = 'ultra_luxury' THEN 'luxury' ELSE d.vehicle_type END AS vehicle_type,
              dl.lat, dl.lng
       FROM drivers d
       JOIN users u ON d.id = u.id
       JOIN driver_locations dl ON dl.phone = u.phone
       WHERE d.is_online = true
         AND d.verification_status = 'approved'
         AND dl.updated_at > NOW() - INTERVAL '15 minutes'
         AND NOT EXISTS (
           SELECT 1 FROM rides r2
           WHERE r2.driver_id = d.id AND r2.status IN ('matched','arrived','started') AND r2.parcel_parked_at IS NULL
         )`
    );
    const drivers = drRes.rows
      .filter(dr => dr.lat && dr.lng)
      .map(dr => ({ lat: parseFloat(dr.lat), lng: parseFloat(dr.lng), vehicleType: dr.vehicle_type }))
      .filter(dr => haversineKm(clat, clng, dr.lat, dr.lng) <= 6)
      .slice(0, 25);
    res.json({ drivers });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// GET /api/rides/history
// ── GET /api/rides/green-summary?phone= — a rider's lifetime CO₂ saving ─────
// Counts every completed electric ride they have ever taken. Computed live
// from distance_km, so rides taken before this feature existed are included.
router.get('/green-summary', gUser, gOwn('phone'), async (req, res) => {
  const { phone } = req.query;
  if (!phone) return res.status(400).json({ error: 'phone required' });
  try {
    const r = await db.query(
      `SELECT ride_type, distance_km FROM rides
       WHERE passenger_id = (SELECT id FROM users WHERE phone = $1)
         AND status = 'completed' AND distance_km IS NOT NULL`,
      [phone]
    );
    let grams = 0, greenRides = 0, greenKm = 0, totalRides = 0;
    for (const row of r.rows) {
      totalRides++;
      if (!isGreen(row.ride_type)) continue;
      greenRides++;
      greenKm += parseFloat(row.distance_km) || 0;
      grams += co2SavedGrams(row.ride_type, row.distance_km);
    }
    res.json({
      co2_saved_g: grams,
      ...co2Equivalent(grams),
      green_rides: greenRides,
      green_km: Math.round(greenKm * 10) / 10,
      total_rides: totalRides,
      // Share of their rides that were electric — the number that actually
      // nudges behaviour, since a lifetime total only ever goes up.
      green_share_pct: totalRides ? Math.round((greenRides / totalRides) * 100) : 0,
      // So the app can show "this choice saves ~Xg" at the moment of booking
      // without holding its own copy of the emission factors.
      factors: greenFactors(),
      estimate: true,
    });
  } catch (err) {
    console.error('[green-summary]', err.message);
    res.status(500).json({ error: 'Something went wrong — please try again' });
  }
});

router.get('/history', gUser, gOwn('phone'), async (req, res) => {
  const { phone } = req.query;
  try {
    const result = await db.query(
      `SELECT r.id, r.pickup, r.drop_location, r.fare, r.ride_type, r.status, r.created_at,
              r.distance_km, r.is_parcel, r.rating AS my_rating,
              d.name AS driver_name, d.phone AS driver_phone, r.driver_id
       FROM rides r JOIN users u ON r.passenger_id = u.id LEFT JOIN users d ON r.driver_id = d.id
       WHERE u.phone = $1 ORDER BY r.created_at DESC LIMIT 50`,
      [phone]
    );
    // Computed here rather than stored, so historical rides count too and a
    // corrected factor corrects the whole history — see services/green.js.
    const rides = result.rows.map(r => ({
      ...r,
      is_green: isGreen(r.ride_type),
      co2_saved_g: r.status === 'completed' ? co2SavedGrams(r.ride_type, r.distance_km) : 0,
    }));
    res.json({ rides });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// GET /api/rides/payment-status/:rideId
router.get('/payment-status/:rideId', gUser, gRide('rideId'), async (req, res) => {
  try {
    const result = await db.query(`SELECT payment_status, payment_method, fare, discount, commission_amount FROM rides WHERE id = $1`, [req.params.rideId]);
    if (result.rows.length === 0) return res.json({ status: 'not_found' });
    const row = result.rows[0];
    row.net_fare = Math.max(0, parseFloat(row.fare || 0) - parseFloat(row.discount || 0));
    res.json(row);
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// GET /api/rides/driver-location/:rideId
// Priority: Redis > in-memory > Postgres
router.get('/driver-location/:rideId', gUser, gRide('rideId'), async (req, res) => {
  try {
    const rideId = req.params.rideId;

    // 1. Try Redis (fastest, written on every location update)
    const cached = await getDriverLoc(rideId).catch(() => null);
    if (cached) return res.json({ location: cached });

    // 2. In-memory map (driver app on same server instance)
    const result = await db.query(`SELECT u.phone FROM rides r JOIN users u ON r.driver_id = u.id WHERE r.id = $1`, [rideId]);
    if (result.rows.length === 0) return res.json({ location: null });
    const driverPhone = result.rows[0].phone;
    const memLoc = driverLocations[driverPhone];
    if (memLoc) return res.json({ location: memLoc });

    // 3. Postgres fallback
    const dbLoc = await db.query('SELECT lat, lng, updated_at FROM driver_locations WHERE phone = $1', [driverPhone]);
    if (dbLoc.rows[0]) {
      const loc = { lat: parseFloat(dbLoc.rows[0].lat), lng: parseFloat(dbLoc.rows[0].lng), updated: new Date(dbLoc.rows[0].updated_at).getTime() };
      return res.json({ location: loc });
    }
    res.json({ location: null });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// POST /api/rides/switch-vehicle — customer switches vehicle type while searching
router.post('/switch-vehicle', gUser, gRide('ride_id'), async (req, res) => {
  const { ride_id, new_vehicle_type } = req.body;
  if (!['auto', 'bike', 'car', 'car_7', 'eriksha', 'luxury', 'green_bike', 'electric_auto'].includes(new_vehicle_type))
    return res.status(400).json({ error: 'Invalid vehicle type' });
  try {
    const r = await db.query(
      `SELECT pickup_lat, pickup_lng, distance_km, est_duration_min, booked_is_night, discount, is_intercity
         FROM rides WHERE id=$1 AND status='requested' AND driver_id IS NULL`,
      [ride_id]
    );
    if (!r.rows[0]) return res.json({ success: false, message: 'Ride not found or already assigned' });
    // Intercity fares use their own long-distance model — a city-rate recalc here would misprice a 300km trip
    if (r.rows[0].is_intercity) return res.json({ success: false, message: 'Vehicle switch is not available for intercity trips' });
    const { pickup_lat, pickup_lng } = r.rows[0];

    /* Same fare rule as /book (it used to read a 'distance' column that does
       not exist, so every switch failed, and priced with an old base+per-km
       formula). Same trip, same time estimate, same night flag as booked;
       any surge from the old vehicle is dropped (base_fare cleared). */
    const fareRes = await db.query('SELECT * FROM fare_settings WHERE vehicle_type=$1', [new_vehicle_type]);
    if (!fareRes.rows[0]) return res.json({ success: false, message: 'This vehicle type is not available right now' });
    const f = fareRes.rows[0];
    const dist = parseFloat(r.rows[0].distance_km) || 5;
    const dur = r.rows[0].est_duration_min != null ? parseFloat(r.rows[0].est_duration_min) : (dist / 20) * 60;
    let isNight = r.rows[0].booked_is_night;
    if (isNight == null) {
      const hour = getISTHour();
      isNight = hour >= parseInt(String(f.night_start || '22').split(':')[0]) || hour < parseInt(String(f.night_end || '6').split(':')[0]);
    }
    const calc = calculateFare(f, dist, dur, !!isNight);
    const newFare = calc.fare;
    const newDiscount = Math.min(parseFloat(r.rows[0].discount || 0), newFare);

    // Update ride_type + clear queue (old BullMQ jobs will see mismatched ride_type and bail)
    await db.query(
      `UPDATE rides SET ride_type=$1, fare=$2, platform_fee=$3, discount=$4, base_fare=NULL,
         assigned_to_phone=NULL, assignment_expires_at=NULL, assignment_queue='[]' WHERE id=$5`,
      [new_vehicle_type, newFare, calc.platform_fee, newDiscount, ride_id]
    );

    emitRideUpdate(ride_id, { status: 'searching', new_vehicle_type, new_fare: '₹' + newFare });

    assignRideToNextDriver(ride_id, pickup_lat, pickup_lng, new_vehicle_type).catch(() => {});

    res.json({ success: true, new_vehicle_type, new_fare: '₹' + newFare, message: `Searching for a ${new_vehicle_type} driver...` });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// POST /api/rides/extension-request
router.post('/extension-request', gUser, gOwn('customer_phone'), async (req, res) => {
  const { customer_phone, new_drop } = req.body;
  const original_ride_id = req.body.original_ride_id;
  const new_drop_lat = req.body.new_drop_lat ? parseFloat(req.body.new_drop_lat) : null;
  const new_drop_lng = req.body.new_drop_lng ? parseFloat(req.body.new_drop_lng) : null;
  if (!original_ride_id || !customer_phone || !new_drop) return res.status(400).json({ error: 'Fields missing' });
  try {
    const rideRes = await db.query(
      `SELECT r.*, u_d.phone AS driver_phone, u_d.name AS driver_name
       FROM rides r JOIN users u_d ON r.driver_id::text = u_d.id::text WHERE r.id = $1`, [original_ride_id]
    );
    if (!rideRes.rows[0]) return res.json({ success: false, error: 'Ride not found' });
    const ride = rideRes.rows[0];
    if (ride.status !== 'completed') return res.json({ success: false, error: 'Ride not yet completed' });

    const completedAt = ride.completed_at || ride.created_at;
    const minAgo = (Date.now() - new Date(completedAt).getTime()) / 60000;
    if (minAgo > 15) return res.json({ success: false, expired: true, error: '15-minute window has expired — please book a new ride' });

    const busy = await db.query(
      `SELECT id FROM rides WHERE driver_id = (SELECT id FROM users WHERE phone=$1) AND status IN ('accepted','inride','matched','arrived','started') LIMIT 1`,
      [ride.driver_phone]
    );
    if (busy.rows[0]) return res.json({ success: false, busy: true, error: 'Driver is currently busy with another customer' });

    let estFare = 50;
    if (new_drop_lat && new_drop_lng && ride.drop_lat && ride.drop_lng) {
      const km = haversineKm(parseFloat(ride.drop_lat), parseFloat(ride.drop_lng), new_drop_lat, new_drop_lng);
      const fs = await db.query('SELECT * FROM fare_settings WHERE vehicle_type=$1', [ride.ride_type]);
      const f = fs.rows[0] || { base_fare: 25, per_km_rate: 12 };
      estFare = Math.max(20, Math.round(parseFloat(f.base_fare) + km * parseFloat(f.per_km_rate)));
    }

    await db.query("UPDATE ride_extensions SET status='cancelled' WHERE driver_phone=$1 AND status='pending'", [ride.driver_phone]);
    const extR = await db.query(
      `INSERT INTO ride_extensions (original_ride_id, customer_phone, driver_phone, pickup, pickup_lat, pickup_lng, new_drop, new_drop_lat, new_drop_lng, vehicle_type, estimated_fare, window_expires_at, response_expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, NOW() + INTERVAL '15 minutes', NOW() + INTERVAL '60 seconds') RETURNING *`,
      [original_ride_id, customer_phone, ride.driver_phone, ride.drop_location, ride.drop_lat || null, ride.drop_lng || null, new_drop, new_drop_lat, new_drop_lng, ride.ride_type, estFare]
    );
    sendFCM(ride.driver_phone, '🔄 Ride Extension!', `${ride.drop_location} → ${new_drop} — ₹${estFare} | Accept within 60 sec`, { type: 'ride_extension' }, { channelId: 'ride_requests', role: 'driver' });

    const extId = extR.rows[0].id;
    setTimeout(async () => {
      try { await db.query("UPDATE ride_extensions SET status='expired' WHERE id=$1 AND status='pending'", [extId]); } catch (_e) {}
    }, 62000);

    res.json({ success: true, extension_id: extId, estimated_fare: estFare, driver_name: ride.driver_name, driver_phone: maskPhone(ride.driver_phone) });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// GET /api/rides/extension-status/:id
router.get('/extension-status/:id', gUser, gExt('id'), async (req, res) => {
  try {
    const r = await db.query('SELECT * FROM ride_extensions WHERE id=$1', [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Extension not found' });
    const ext = r.rows[0];
    if (ext.status === 'pending' && new Date(ext.response_expires_at) < new Date()) {
      await db.query("UPDATE ride_extensions SET status='expired' WHERE id=$1", [ext.id]);
      return res.json({ status: 'expired' });
    }
    res.json({ status: ext.status, new_ride_id: ext.new_ride_id, estimated_fare: ext.estimated_fare, seconds_left: Math.max(0, Math.ceil((new Date(ext.response_expires_at).getTime() - Date.now()) / 1000)) });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// GET /api/rides/extension-pending
router.get('/extension-pending', gUser, gOwn('phone'), async (req, res) => {
  const { phone } = req.query;
  if (!phone) return res.status(400).json({ error: 'phone required' });
  try {
    const r = await db.query(
      `SELECT e.*, u.name AS customer_name FROM ride_extensions e JOIN users u ON u.phone = e.customer_phone
       WHERE e.driver_phone=$1 AND e.status='pending' AND e.response_expires_at > NOW() ORDER BY e.created_at DESC LIMIT 1`,
      [phone]
    );
    if (!r.rows[0]) return res.json({ extension: null });
    const ext = r.rows[0];
    res.json({ extension: { ...ext, seconds_left: Math.max(0, Math.ceil((new Date(ext.response_expires_at).getTime() - Date.now()) / 1000)) } });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// POST /api/rides/extension-accept
router.post('/extension-accept', gUser, gExt('extension_id'), async (req, res) => {
  const { extension_id } = req.body;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const extR = await client.query("SELECT * FROM ride_extensions WHERE id=$1 AND status='pending' AND response_expires_at > NOW()", [extension_id]);
    if (!extR.rows[0]) { await client.query('ROLLBACK'); client.release(); return res.json({ success: false, error: 'Request expired or not found' }); }
    const ext = extR.rows[0];
    const newRide = await client.query(
      `INSERT INTO rides (passenger_id, driver_id, pickup, pickup_lat, pickup_lng, drop_location, drop_lat, drop_lng, ride_type, fare, status, payment_method)
       SELECT passenger_id, driver_id, $1, $2, $3, $4, $5, $6, ride_type, $7, 'matched', payment_method FROM rides WHERE id = $8 RETURNING *`,
      [ext.pickup, ext.pickup_lat, ext.pickup_lng, ext.new_drop, ext.new_drop_lat, ext.new_drop_lng, ext.estimated_fare, ext.original_ride_id]
    );
    await client.query("UPDATE ride_extensions SET status='accepted', new_ride_id=$1 WHERE id=$2", [newRide.rows[0].id, extension_id]);
    await client.query('COMMIT');
    client.release();
    sendFCM(ext.customer_phone, '✅ Extension Accepted!', `Your driver is on the way — ${ext.new_drop}`, { type: 'extension_accepted', ride_id: String(newRide.rows[0].id) }, { role: 'customer' });
    emitRideUpdate(ext.original_ride_id, { status: 'extension_accepted', new_ride_id: newRide.rows[0].id, fare: ext.estimated_fare });
    res.json({ success: true, new_ride_id: newRide.rows[0].id, fare: ext.estimated_fare });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {}); client.release();
    console.error('[rides] extension-accept:', err.message);
    res.status(500).json({ error: 'Something went wrong — please try again' });
  }
});

// POST /api/rides/extension-reject
router.post('/extension-reject', gUser, gExt('extension_id'), async (req, res) => {
  const { extension_id } = req.body;
  try {
    const r = await db.query("UPDATE ride_extensions SET status='rejected' WHERE id=$1 RETURNING customer_phone, new_drop", [extension_id]);
    if (r.rows[0]) sendFCM(r.rows[0].customer_phone, '❌ Extension Declined', 'Driver declined the extension — please book a new ride', {}, { role: 'customer' });
    res.json({ success: true });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// POST /api/rides/rate-customer
router.post('/rate-customer', gUser, gOwn('driver_phone'), async (req, res) => {
  const { ride_id, driver_phone, rating } = req.body;
  const r = parseInt(rating);
  if (!ride_id || !driver_phone) return res.status(400).json({ error: 'ride_id and driver_phone required' });
  if (![1, 2, 3, 4, 5].includes(r)) return res.status(400).json({ error: 'Rating must be between 1 and 5' });
  try {
    const check = await db.query(
      `SELECT r.id, r.passenger_id FROM rides r
       JOIN users d ON r.driver_id = d.id
       WHERE r.id=$1 AND d.phone=$2 AND r.status IN ('completed','cash_confirmed')`,
      [ride_id, driver_phone]
    );
    if (!check.rows[0]) return res.status(400).json({ error: 'Ride not found or does not belong to you' });

    await db.query('UPDATE rides SET customer_rating=$1 WHERE id=$2', [r, ride_id]);

    // Recalculate customer average rating
    const pid = check.rows[0].passenger_id;
    await db.query(
      `UPDATE users SET customer_rating = (
         SELECT ROUND(AVG(customer_rating)::numeric, 1) FROM rides
         WHERE passenger_id=$1 AND customer_rating IS NOT NULL
       ) WHERE id=$1`,
      [pid]
    ).catch(() => {});

    res.json({ success: true });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// POST /api/rides/surge-fare
// Customer boosts fare after all radii exhausted — absolute (base_fare + surge_amount)
router.post('/surge-fare', gUser, gOwn('customer_phone'), async (req, res) => {
  const { ride_id, customer_phone, surge_amount } = req.body;
  const amt = parseInt(surge_amount);
  if (!ride_id || !customer_phone) return res.status(400).json({ error: 'ride_id and customer_phone required' });
  if (![10, 20, 30, 40, 50, 80, 100, 150].includes(amt)) return res.status(400).json({ error: 'Invalid surge amount (10/20/30/40/50/80/100/150 allowed)' });
  try {
    await db.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS surge_count INTEGER DEFAULT 0').catch(() => {});
    await db.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS base_fare INTEGER').catch(() => {});

    const cu = await db.query('SELECT id FROM users WHERE phone=$1', [customer_phone]);
    if (!cu.rows[0]) return res.status(404).json({ error: 'Customer not found' });

    const rideRes = await db.query(
      `SELECT id, fare, base_fare, surge_count, pickup_lat, pickup_lng, ride_type
       FROM rides WHERE id=$1 AND passenger_id=$2 AND status='requested' AND driver_id IS NULL`,
      [ride_id, cu.rows[0].id]
    );
    if (!rideRes.rows[0]) return res.status(400).json({ error: 'Ride not available for surge' });

    const r = rideRes.rows[0];
    // Absolute fare: always base_fare + selected_amount (prevents cumulative drift)
    const baseFare = parseInt(r.base_fare) || parseInt(r.fare);
    const newFare = baseFare + amt;
    const newSurgeCount = (parseInt(r.surge_count) || 0) + 1;

    await db.query(
      `UPDATE rides SET
         fare                  = $1,
         surge_count           = $2,
         base_fare             = COALESCE(base_fare, fare),
         assigned_to_phone     = NULL,
         assignment_expires_at = NULL,
         assignment_queue      = '[]',
         offered_phones        = '{}',
         rejected_phones       = '{}',
         current_radius_m      = NULL
       WHERE id = $3`,
      [newFare, newSurgeCount, ride_id]
    );

    // Re-broadcast from 500m again (afterSurge=true → final failure → no_driver_final)
    assignRideToNextDriver(ride_id, r.pickup_lat, r.pickup_lng, r.ride_type, null, 5, true).catch(() => {});

    res.json({
      success: true,
      new_fare: '₹' + newFare,
      surge_count: newSurgeCount,
    });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// ── GET /api/rides/track-info/:rideId — public, no auth, for live tracking page ──
router.get('/track-info/:rideId', async (req, res) => {
  try {
    const { rideId } = req.params;
    const result = await db.query(
      `SELECT r.id, r.status, r.pickup, r.drop_location,
              r.pickup_lat, r.pickup_lng, r.drop_lat, r.drop_lng, r.ride_type,
              u.name  AS driver_name,
              d.vehicle_no, d.vehicle_brand, d.vehicle_model, d.vehicle_type
       FROM rides r
       LEFT JOIN users   u ON r.driver_id = u.id
       LEFT JOIN drivers d ON r.driver_id = d.id
       WHERE r.id = $1`,
      [rideId]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Ride not found' });
    const r = result.rows[0];
    res.json({
      rideId:    r.id,
      status:    r.status,
      pickup:    r.pickup,
      drop:      r.drop_location,
      pickupLat: r.pickup_lat ? parseFloat(r.pickup_lat) : null,
      pickupLng: r.pickup_lng ? parseFloat(r.pickup_lng) : null,
      dropLat:   r.drop_lat   ? parseFloat(r.drop_lat)   : null,
      dropLng:   r.drop_lng   ? parseFloat(r.drop_lng)   : null,
      rideType:  r.ride_type,
      driver: r.driver_name ? {
        name:      r.driver_name,
        vehicleNo: r.vehicle_no || '',
        vehicle:   [r.vehicle_brand, r.vehicle_model].filter(Boolean).join(' '),
      } : null,
    });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// POST /api/rides/pre-accept — driver accepts a pre-assignment offer
router.post('/pre-accept', gUser, gOwn('phone'), async (req, res) => {
  const { ride_id, phone } = req.body;
  if (!ride_id || !phone) return res.status(400).json({ error: 'ride_id and phone required' });
  try {
    const r = await db.query(
      `SELECT r.id, r.pickup, r.fare
       FROM rides r
       WHERE r.id = $1 AND r.status = 'pre_assigned' AND r.pre_accepted_driver_phone = $2`,
      [ride_id, phone]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Pre-assigned ride not found or does not belong to you' });

    // Confirm acceptance — emit to customer so they know driver confirmed
    emitToRoom('ride_' + ride_id, 'rideUpdate', {
      rideId: ride_id, status: 'pre_assigned', pre_accepted: true,
      message: 'Driver confirmed — they will come after completing the current ride',
    });
    res.json({ success: true, message: 'Ride added to queue!' });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// POST /api/rides/pre-decline — driver declines a pre-assignment offer
router.post('/pre-decline', gUser, gOwn('phone'), async (req, res) => {
  const { ride_id, phone } = req.body;
  if (!ride_id || !phone) return res.status(400).json({ error: 'ride_id and phone required' });
  try {
    const r = await db.query(
      `UPDATE rides SET status='requested', pre_accepted_driver_phone=NULL, pre_accepted_at=NULL
       WHERE id=$1 AND status='pre_assigned' AND pre_accepted_driver_phone=$2
       RETURNING id, pickup_lat, pickup_lng, ride_type`,
      [ride_id, phone]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Pre-assigned ride not found' });
    const ride = r.rows[0];

    // Tell customer we're searching again
    emitToRoom('ride_' + ride_id, 'rideUpdate', {
      rideId: ride_id, status: 'searching',
      message: 'Driver unavailable — searching again...',
    });

    // Queue recheck: try next pre-assignable driver or fall to surge
    rideQueue.add('ride-assignment', {
      type: 'pre-assign-recheck',
      rideId: ride_id,
      pickupLat: ride.pickup_lat, pickupLng: ride.pickup_lng, rideType: ride.ride_type,
      excludePhones: [phone],
    }, { delay: 500 }).catch(() => {});

    res.json({ success: true });
  } catch (err) { console.error('[rides]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

// ── GET /api/rides/customer-analytics?phone=X ──────────────────────────────
router.get('/customer-analytics', gUser, gOwn('phone'), async (req, res) => {
  const { phone } = req.query;
  if (!phone) return res.status(400).json({ error: 'phone required' });
  try {
    const userRes = await db.query(`SELECT id FROM users WHERE phone = $1 LIMIT 1`, [phone]);
    if (!userRes.rows.length) return res.json({ total_rides: 0, total_spent: 0, avg_fare: 0, total_savings: 0, monthly: [], vehicle: {}, days7: [], payment_methods: {} });
    const uid = userRes.rows[0].id;

    const [agg, monthly, vehicle, days7, payMethods] = await Promise.all([
      // Aggregate totals
      db.query(`
        SELECT
          COUNT(*) FILTER (WHERE status = 'completed') AS total_rides,
          COALESCE(SUM(fare - COALESCE(discount,0)) FILTER (WHERE status = 'completed'), 0) AS total_spent,
          COALESCE(ROUND(AVG(fare) FILTER (WHERE status = 'completed'), 0), 0) AS avg_fare,
          COALESCE(SUM(discount) FILTER (WHERE discount > 0 AND status = 'completed'), 0) AS total_savings
        FROM rides WHERE passenger_id = $1`, [uid]),

      // Monthly breakdown — last 6 months
      db.query(`
        SELECT TO_CHAR(DATE_TRUNC('month', created_at), 'Mon') AS label,
               EXTRACT(MONTH FROM created_at)::int AS mon,
               EXTRACT(YEAR FROM created_at)::int AS yr,
               COUNT(*) FILTER (WHERE status = 'completed') AS rides,
               COALESCE(SUM(fare - COALESCE(discount,0)) FILTER (WHERE status = 'completed'), 0) AS spent
        FROM rides
        WHERE passenger_id = $1 AND created_at >= NOW() - INTERVAL '6 months'
        GROUP BY DATE_TRUNC('month', created_at), label, mon, yr
        ORDER BY yr, mon`, [uid]),

      // Vehicle type breakdown
      db.query(`
        SELECT ride_type, COUNT(*) AS count
        FROM rides WHERE passenger_id = $1 AND status = 'completed'
        GROUP BY ride_type`, [uid]),

      // Last 7 days
      db.query(`
        SELECT dates.day,
               TO_CHAR(dates.day, 'Dy') AS label,
               COALESCE(r.rides, 0) AS rides,
               COALESCE(r.spent, 0) AS spent
        FROM (SELECT generate_series((NOW() AT TIME ZONE 'Asia/Kolkata')::date - 6, (NOW() AT TIME ZONE 'Asia/Kolkata')::date, '1 day'::interval)::date AS day) AS dates
        LEFT JOIN (
          -- IST days (created_at is UTC without a zone)
          SELECT (created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date AS day, COUNT(*) AS rides,
                 COALESCE(SUM(fare - COALESCE(discount,0)),0) AS spent
          FROM rides WHERE passenger_id = $1 AND status = 'completed'
            AND created_at >= NOW() - INTERVAL '8 days'
          GROUP BY 1
        ) AS r ON r.day = dates.day
        ORDER BY dates.day`, [uid]),

      // Payment method breakdown
      db.query(`
        SELECT payment_method, COUNT(*) AS count
        FROM rides WHERE passenger_id = $1 AND status = 'completed' AND payment_method IS NOT NULL
        GROUP BY payment_method`, [uid]),
    ]);

    const vehicleMap = {};
    vehicle.rows.forEach(r => { vehicleMap[r.ride_type] = parseInt(r.count); });

    const payMap = {};
    payMethods.rows.forEach(r => { payMap[r.payment_method] = parseInt(r.count); });

    res.json({
      total_rides:   parseInt(agg.rows[0].total_rides),
      total_spent:   Math.round(parseFloat(agg.rows[0].total_spent)),
      avg_fare:      Math.round(parseFloat(agg.rows[0].avg_fare)),
      total_savings: Math.round(parseFloat(agg.rows[0].total_savings)),
      monthly:       monthly.rows.map(r => ({ label: r.label, rides: parseInt(r.rides), spent: Math.round(parseFloat(r.spent)) })),
      vehicle:       vehicleMap,
      days7:         days7.rows.map(r => ({ label: r.label, rides: parseInt(r.rides), spent: Math.round(parseFloat(r.spent)) })),
      payment_methods: payMap,
    });
  } catch (err) { console.error('[rides/customer-analytics]', err.message); res.status(500).json({ error: 'Something went wrong — please try again' }); }
});

module.exports = router;
module.exports.completeRidePayment = completeRidePayment;
