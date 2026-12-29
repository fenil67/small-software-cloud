-- email_hash was base64 of the erased email address, so it gave the address back.
-- Changes data: removes that one key from old erase events, nothing else.
SET LOCAL ssc.allow_erase = 'on';
UPDATE activity_events
SET metadata = metadata - 'email_hash'
WHERE event_type = 'admin.person_erased' AND metadata ? 'email_hash';
SET LOCAL ssc.allow_erase = 'off';
