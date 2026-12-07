const { initializeApp: initFirebaseApp, cert } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');
const db = require('./db');

let firebaseMessaging = null;

try {
  const sa = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (sa) {
    const serviceAccount = JSON.parse(sa);
    initFirebaseApp({ credential: cert(serviceAccount) });
    firebaseMessaging = getMessaging();
    console.log('✅ Firebase Admin initialized (direct FCM path active)');
  } else {
    console.log('⚠️ FIREBASE_SERVICE_ACCOUNT not set — native FCM tokens will be dropped; only Expo relay tokens will work');
  }
} catch (e) {
  console.log('⚠️ Firebase Admin error:', e.message);
}

// options.channelId : 'ride_requests' for drivers, 'default' for customers
// options.role      : 'driver' | 'customer' (default 'customer')
//   driver  → reads driver_fcm_token, falls back to fcm_token for drivers who haven't re-logged
//   customer→ reads fcm_token only
/* Send to a token you already hold, with no user lookup.
   Needed for exactly one case: telling someone their account has been deleted.
   sendFCM finds the token by phone, and after a deletion there is no phone and
   no token left to find — so the caller reads the token first, deletes, and
   sends here only once the deletion has actually succeeded. Sending before,
   which is what used to happen, told people their account was gone even when
   the delete had failed. */
async function sendToToken(token, title, body, data = {}, options = {}) {
  if (!token) return;
  return sendFCM(null, title, body, data, { ...options, _token: token });
}

async function sendFCM(phone, title, body, data = {}, options = {}) {
  const channelId = options.channelId || 'default';
  const role      = options.role || 'customer';
  const imageUrl  = options.imageUrl  || null;
  const tag       = options.tag   || null;   // same tag → replaces the earlier notification
  const color     = options.color || null;   // accent for the small icon / app name
  try {
    let token = options._token || null;
    if (!token) {
      /* Driver ka sandesh SIRF driver app ko - grahak wale token par nahi.

         Pehle yahan COALESCE(driver_fcm_token, fcm_token) tha: driver ka token
         na mile to grahak wale par bhej do. Wo "kuchh na jaane se behtar" wali
         soch thi, par sach ulta nikla - ek captain ne registration bheja, uska
         driver_fcm_token abhi saved hi nahi tha, aur "Aapka account approve ho
         gaya" wali soochna SPPERO (grahak app) me aa gayi. Usne tap kiya to
         Sppero Buddy ki jagah grahak app khul gayi, home page par.

         Yaani wo fallback madad nahi karta - wo sandesh ko galat app me daal
         deta hai, jahan uska koi matlab nahi aur tap karne par galat app
         khulti hai. Token na ho to na bhejna hi theek hai; asli ilaaj ye hai
         ki driver app apna token pehle hi save kare (registration ke turant
         baad), aur wo alag se kiya gaya hai. */
      const col  = role === 'driver' ? 'driver_fcm_token' : 'fcm_token';
      // Normalize: strip +91 or 91 prefix so DB lookup always uses 10-digit phone
      const normalizedPhone = String(phone).replace(/^\+?91(\d{10})$/, '$1');
      const user = await db.query(`SELECT ${col} AS fcm_token FROM users WHERE phone = $1`, [normalizedPhone]);
      token = user.rows[0]?.fcm_token;
    }
    if (!token) { console.log('⚠️ No FCM token for', phone, `(role: ${role})`); return; }

    // ── Expo relay path (ExponentPushToken[xxx]) ────────────────────────────
    // Note: Expo relay requires FCM V1 credentials uploaded to expo.dev/accounts/
    //       project → Credentials → Android. Without this, killed-app notifications
    //       will silently fail.
    if (token.startsWith('ExponentPushToken')) {
      const payload = {
        to: token,
        title,
        body,
        sound: 'default',
        priority: 'high',
        channelId,
        ttl: 300,
        data: { ...data, ...(imageUrl ? { image_url: imageUrl } : {}) },
      };
      const expoRes = await fetch('https://exp.host/--/api/v2/push/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Accept-Encoding': 'gzip, deflate' },
        body: JSON.stringify(payload),
      });
      const expoData = await expoRes.json().catch(() => ({}));
      // Expo response wraps status in expoData.data for single sends
      const result = expoData?.data || expoData;
      if (result?.status === 'error') {
        console.log('❌ Expo push error for', phone, ':', result.message, '| details:', JSON.stringify(result.details));
        console.log('   → If this is DeviceNotRegistered, driver needs to re-login to refresh token');
        console.log('   → If this is a FCM error, upload FCM V1 credentials to expo.dev project credentials');
      } else {
        console.log('✅ Expo FCM sent to', phone, 'channel:', channelId, '| ticket:', result?.id || 'ok');
      }
      return;
    }

    // ── Direct Firebase Admin path (native FCM token) ───────────────────────
    // Used when driver app sends getDevicePushTokenAsync() token.
    // This bypasses Expo relay entirely — most reliable for killed-app delivery.
    if (!firebaseMessaging) {
      console.log('⚠️ Firebase Admin not initialized — native FCM token for', phone, 'dropped. Set FIREBASE_SERVICE_ACCOUNT env var in Railway.');
      return;
    }
    // Map legacy channel → v2 so any old call sites automatically get the right channel.
    const resolvedChannel = channelId === 'ride_requests' ? 'ride_requests_v2' : channelId;
    const fcmData = { ...data, ...(imageUrl ? { image_url: imageUrl } : {}) };
    await firebaseMessaging.send({
      token,
      notification: { title, body, ...(imageUrl ? { imageUrl } : {}) },
      data: Object.fromEntries(Object.entries(fcmData).map(([k, v]) => [k, String(v)])),
      android: {
        priority: 'high',
        notification: {
          // Ride offers carry the custom alert tone, not the system default.
          // On Android 8+ the CHANNEL's sound wins for a channel that already
          // exists, so this mostly matters on the first notification after a
          // fresh install (before the app has created its channels) — but
          // sending 'default' there meant a driver's very first ride offer
          // could arrive with an ordinary notification blip instead of the
          // alarm tone, which is exactly the one that must not be missed.
          sound: resolvedChannel.startsWith('ride_requests') ? 'ride_alert' : 'default',
          channelId: resolvedChannel,
          priority: 'max',
          visibility: 'public',
          vibrateTimingsMillis: [0, 800, 200, 800, 200, 800],
          defaultVibrateTimings: false,
          notificationCount: 1,
          ...(imageUrl ? { imageUrl } : {}),
          ...(tag ? { tag } : {}),
          ...(color ? { color } : {}),
        },
      },
    });
    console.log('✅ Firebase (direct) FCM sent to', phone, 'channel:', resolvedChannel);
  } catch (e) {
    console.log('FCM error for', phone, ':', e.message);
    if (e.code === 'messaging/registration-token-not-registered') {
      console.log('   → Token expired/invalid for', phone, `(role: ${role}) — user needs to re-login`);
      // Clear the stale token so future attempts don't waste time
      const clearCol = role === 'driver' ? 'driver_fcm_token' : 'fcm_token';
      db.query(`UPDATE users SET ${clearCol} = NULL WHERE phone = $1`, [phone]).catch(() => {});
    }
  }
}

module.exports = { sendFCM, sendToToken };
