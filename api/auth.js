// /api/auth?action=register | login | verify | logout | me
import { router, bad, HttpError, clientIp } from './_lib/http.js';
import { q, one } from './_lib/db.js';
import { issueCode, checkCode, startDonorSession, endDonorSession, currentDonor } from './_lib/auth.js';
import { sendMail, devMailMode, esc } from './_lib/mail.js';
import * as R from './_lib/rules.js';

async function sendCode(email, name) {
  const code = await issueCode(email);
  try {
    await sendMail({
    to: email,
    subject: `${code} is your SavePulse code`,
    title: 'Your login code',
    text: `Your SavePulse code is ${code}. It works for 10 minutes. If you did not ask for it, ignore this email.`,
    html: `<p>Hi ${esc(name || 'there')},</p><p>Your SavePulse code is</p>
           <p style="font-size:34px;font-weight:bold;letter-spacing:8px;margin:10px 0;color:#D7192A">${code}</p>
           <p>It works for 10 minutes. If you did not ask for it, you can ignore this email.</p>`,
    });
  } catch (e) {
    // The email did not go out: forget the code so the person can press "Send code" again straight away.
    console.error('code mail', e?.message || e);
    await q('DELETE FROM login_codes WHERE email = $1', [email]).catch(() => {});
    throw new HttpError(503, "We couldn't send the email just now. Please try again in a minute.", { retry: true });
  }
  // Only on your Mac without email set up: hand the code back so you can test the flow.
  return devMailMode() ? { devCode: code } : {};
}

export const publicDonor = (d) => d && ({
  id: d.id, name: d.name, email: d.email, phone: d.phone, city: d.city, blood_group: d.blood_group,
  sex: d.sex, dob: R.isoDate(d.dob), weight_kg: d.weight_kg, available: d.available, member_since: d.created_at,
});

export default router({
  async 'POST register'({ req, body }) {
    R.honeypot(body);
    await R.rateLimit('otp:ip:' + clientIp(req), 10, 3600);
    const d = {
      name: R.text(body.name, 'Name', { min: 2, max: 80 }),
      email: R.email(body.email),
      phone: R.phone(body.phone),
      city: R.text(body.city, 'City', { min: 2, max: 60 }),
      blood_group: R.oneOf(body.blood_group, R.BLOOD_GROUPS, 'blood group'),
      sex: R.oneOf(body.sex, R.SEXES, 'sex'),
      dob: R.date(body.dob, 'Date of birth'),
      weight_kg: R.int(body.weight_kg, 'Weight', 20, 250),
    };
    if (body.consent !== true) throw bad('Please agree to the privacy notice to join.', { field: 'consent' });
    const age = R.ageOn(d.dob);
    if (age < 18 || age > 65) throw bad('Donors need to be between 18 and 65 years old.', { field: 'dob' });
    if (d.weight_kg < 45) throw bad('Donors need to weigh at least 45 kg.', { field: 'weight_kg' });

    // One statement, so two sign-ups with the same email at the same moment cannot both create a donor.
    // An unverified sign-up is overwritten (they may have typed something wrong); a verified one is never touched.
    const saved = await one(`INSERT INTO donors (name, email, phone, city, blood_group, sex, dob, weight_kg, consent_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now())
             ON CONFLICT (email) DO UPDATE SET name=EXCLUDED.name, phone=EXCLUDED.phone, city=EXCLUDED.city, blood_group=EXCLUDED.blood_group,
               sex=EXCLUDED.sex, dob=EXCLUDED.dob, weight_kg=EXCLUDED.weight_kg, consent_at=now()
             WHERE NOT donors.email_verified
             RETURNING id`,
      [d.name, d.email, d.phone, d.city, d.blood_group, d.sex, d.dob, d.weight_kg]);
    if (!saved) throw new HttpError(409, 'This email is already registered. Log in instead.', { login: true });
    return { ok: true, email: d.email, ...(await sendCode(d.email, d.name)) };
  },

  async 'POST login'({ req, body }) {
    await R.rateLimit('otp:ip:' + clientIp(req), 10, 3600);
    const email = R.email(body.email);
    const donor = await one('SELECT name FROM donors WHERE email = $1', [email]);
    // Same answer either way, so nobody can use this form to check whether someone is a donor.
    const extra = donor ? await sendCode(email, donor.name) : {};
    return { ok: true, email, ...extra, message: 'If that email is registered, a 6-digit code is on its way. New here? Sign up instead.' };
  },

  async 'POST verify'({ req, res, body }) {
    await R.rateLimit('verify:ip:' + clientIp(req), 30, 900);
    const email = R.email(body.email);
    if (!(await checkCode(email, body.code))) throw bad('That code is not right. Check the email and try again.');
    const donor = await one('UPDATE donors SET email_verified = TRUE WHERE email = $1 RETURNING *', [email]);
    if (!donor) throw bad('No donor with that email.');
    startDonorSession(res, donor.id);
    return { ok: true, donor: publicDonor(donor) };
  },

  async 'POST logout'({ res }) { endDonorSession(res); return { ok: true }; },

  async 'GET me'({ req }) { return { donor: publicDonor(await currentDonor(req)) }; },
});
