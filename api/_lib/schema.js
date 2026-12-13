// Tables are created automatically on the first API call after a deploy (one statement at a time, Neon HTTP needs that).
// To change the schema: add statements at the end (use IF NOT EXISTS / ADD COLUMN IF NOT EXISTS) and bump SCHEMA_VERSION.
export const SCHEMA_VERSION = 2;

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS bl_meta (version INT NOT NULL)`,

  `CREATE TABLE IF NOT EXISTS donors (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    phone TEXT NOT NULL,
    city TEXT NOT NULL,
    blood_group TEXT NOT NULL,
    sex TEXT NOT NULL,
    dob DATE NOT NULL,
    weight_kg INT NOT NULL,
    available BOOLEAN NOT NULL DEFAULT TRUE,
    email_verified BOOLEAN NOT NULL DEFAULT FALSE,
    consent_at TIMESTAMPTZ NOT NULL,
    reminded_for DATE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS donors_city_group ON donors (lower(city), blood_group)`,

  `CREATE TABLE IF NOT EXISTS login_codes (
    email TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    attempts INT NOT NULL DEFAULT 0,
    sent_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS slots (
    id SERIAL PRIMARY KEY,
    place TEXT NOT NULL,
    address TEXT NOT NULL DEFAULT '',
    city TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'Blood bank',
    starts_at TIMESTAMPTZ NOT NULL,
    capacity INT NOT NULL,
    booked INT NOT NULL DEFAULT 0,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS bookings (
    id SERIAL PRIMARY KEY,
    slot_id INT NOT NULL REFERENCES slots(id) ON DELETE CASCADE,
    donor_id INT NOT NULL REFERENCES donors(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'booked',
    reminded BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (slot_id, donor_id)
  )`,

  `CREATE TABLE IF NOT EXISTS donations (
    id SERIAL PRIMARY KEY,
    donor_id INT NOT NULL REFERENCES donors(id) ON DELETE CASCADE,
    donated_on DATE NOT NULL,
    place TEXT NOT NULL,
    units NUMERIC(3,1) NOT NULL DEFAULT 1,
    booking_id INT UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS donations_donor ON donations (donor_id, donated_on DESC)`,

  `CREATE TABLE IF NOT EXISTS blood_requests (
    id SERIAL PRIMARY KEY,
    patient_name TEXT NOT NULL,
    blood_group TEXT NOT NULL,
    units INT NOT NULL,
    hospital TEXT NOT NULL,
    city TEXT NOT NULL,
    contact_name TEXT NOT NULL,
    contact_phone TEXT NOT NULL,
    contact_email TEXT NOT NULL,
    urgency TEXT NOT NULL,
    needed_by DATE,
    notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    notified_count INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS request_responses (
    id SERIAL PRIMARY KEY,
    request_id INT NOT NULL REFERENCES blood_requests(id) ON DELETE CASCADE,
    donor_id INT NOT NULL REFERENCES donors(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (request_id, donor_id)
  )`,

  `CREATE TABLE IF NOT EXISTS camps (
    id SERIAL PRIMARY KEY,
    org_name TEXT NOT NULL,
    contact_name TEXT NOT NULL,
    email TEXT NOT NULL,
    phone TEXT NOT NULL,
    city TEXT NOT NULL,
    address TEXT NOT NULL DEFAULT '',
    expected_donors INT NOT NULL,
    preferred_date DATE,
    notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'new',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS rate_hits (
    key TEXT NOT NULL,
    window_start TIMESTAMPTZ NOT NULL,
    hits INT NOT NULL DEFAULT 1,
    PRIMARY KEY (key, window_start)
  )`,

  /* ---------- v2: crowd-proofing ---------- */
  // Indexes for the hot paths (dashboard, slot list, request list, cron).
  `CREATE INDEX IF NOT EXISTS bookings_donor_status ON bookings (donor_id, status)`,
  `CREATE INDEX IF NOT EXISTS bookings_slot ON bookings (slot_id, status)`,
  `CREATE INDEX IF NOT EXISTS slots_open ON slots (starts_at) WHERE active`,
  `CREATE INDEX IF NOT EXISTS requests_status_group ON blood_requests (status, blood_group)`,
  `CREATE INDEX IF NOT EXISTS rate_hits_window ON rate_hits (window_start)`,
  `CREATE INDEX IF NOT EXISTS donors_verified ON donors (email_verified, created_at DESC)`,

  // A form sent twice (double tap, retry after a dropped connection) creates one row, not two.
  `ALTER TABLE blood_requests ADD COLUMN IF NOT EXISTS client_key TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS blood_requests_client_key ON blood_requests (client_key)`,
  `ALTER TABLE camps ADD COLUMN IF NOT EXISTS client_key TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS camps_client_key ON camps (client_key)`,

  // Safety nets: the seat counter can never go negative or above what the data allows.
  `DO $$ BEGIN
     ALTER TABLE slots ADD CONSTRAINT slots_booked_nonneg CHECK (booked >= 0);
   EXCEPTION WHEN duplicate_object THEN NULL; END $$`,

  // Booking in ONE transaction. Locks the donor row, so a donor tapping two slots at once gets one booking;
  // takes the seat with a conditional update, so a full slot can never be over-booked by a crowd.
  // Calling it twice for the same slot is harmless (returns 'already' with the same booking id).
  `CREATE OR REPLACE FUNCTION sp_book(p_slot INT, p_donor INT) RETURNS TABLE (result TEXT, bid INT) LANGUAGE plpgsql AS $$
   DECLARE v_id INT;
   BEGIN
     PERFORM 1 FROM donors WHERE id = p_donor FOR UPDATE;
     IF NOT FOUND THEN RETURN QUERY SELECT 'no_donor'::text, NULL::int; RETURN; END IF;
     SELECT b.id INTO v_id FROM bookings b WHERE b.slot_id = p_slot AND b.donor_id = p_donor AND b.status = 'booked';
     IF v_id IS NOT NULL THEN RETURN QUERY SELECT 'already'::text, v_id; RETURN; END IF;
     IF EXISTS (SELECT 1 FROM bookings b JOIN slots s ON s.id = b.slot_id
                WHERE b.donor_id = p_donor AND b.status = 'booked' AND s.starts_at > now()) THEN
       RETURN QUERY SELECT 'has_other'::text, NULL::int; RETURN;
     END IF;
     UPDATE slots SET booked = booked + 1 WHERE id = p_slot AND active AND starts_at > now() AND booked < capacity;
     IF NOT FOUND THEN RETURN QUERY SELECT 'full'::text, NULL::int; RETURN; END IF;
     INSERT INTO bookings (slot_id, donor_id) VALUES (p_slot, p_donor)
       ON CONFLICT (slot_id, donor_id) DO UPDATE SET status = 'booked', reminded = FALSE, created_at = now()
       RETURNING id INTO v_id;
     RETURN QUERY SELECT 'ok'::text, v_id;
   END $$`,

  // Admin attendance change in ONE transaction: booking status, seat count and donation record move together.
  `CREATE OR REPLACE FUNCTION sp_booking_status(p_booking INT, p_status TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
   DECLARE b RECORD; v_day DATE; held BOOLEAN; holds BOOLEAN;
   BEGIN
     SELECT bk.id, bk.status, bk.slot_id, bk.donor_id, s.place, s.starts_at INTO b
       FROM bookings bk JOIN slots s ON s.id = bk.slot_id WHERE bk.id = p_booking FOR UPDATE OF bk;
     IF NOT FOUND THEN RETURN 'missing'; END IF;
     IF b.status = p_status THEN RETURN 'same'; END IF;
     v_day := (b.starts_at AT TIME ZONE 'Asia/Kolkata')::date;
     IF p_status IN ('attended', 'no_show') AND v_day > (now() AT TIME ZONE 'Asia/Kolkata')::date THEN RETURN 'too_early'; END IF;
     held  := b.status IN ('booked', 'attended', 'no_show');
     holds := p_status IN ('booked', 'attended', 'no_show');
     IF held AND NOT holds THEN UPDATE slots SET booked = greatest(booked - 1, 0) WHERE id = b.slot_id; END IF;
     IF holds AND NOT held THEN UPDATE slots SET booked = booked + 1 WHERE id = b.slot_id; END IF;
     UPDATE bookings SET status = p_status WHERE id = p_booking;
     IF p_status = 'attended' THEN
       INSERT INTO donations (donor_id, donated_on, place, units, booking_id) VALUES (b.donor_id, v_day, b.place, 1, p_booking)
         ON CONFLICT (booking_id) DO NOTHING;
     ELSE
       DELETE FROM donations WHERE booking_id = p_booking;
     END IF;
     RETURN 'ok';
   END $$`,

  // Repairs the seat counters from the real bookings (run by the daily cron; cheap, safe any time).
  `CREATE OR REPLACE FUNCTION sp_reconcile_seats() RETURNS INT LANGUAGE sql AS $$
     WITH real AS (SELECT s.id, (SELECT count(*) FROM bookings b WHERE b.slot_id = s.id AND b.status IN ('booked','attended','no_show'))::int AS n
                   FROM slots s WHERE s.starts_at > now() - interval '2 days')
     , fixed AS (UPDATE slots s SET booked = real.n FROM real WHERE s.id = real.id AND s.booked <> real.n RETURNING 1)
     SELECT count(*)::int FROM fixed
   $$`,
];
