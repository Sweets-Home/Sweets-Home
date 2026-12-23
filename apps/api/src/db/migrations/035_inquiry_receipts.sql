-- P03-FIX-1: receipts of inquiry.create written before P03-05 hold the whole inquiry, allergy notes included, and a digest with no key,
-- which likely notes could be tried against. Keep only what a receipt holds today, the inquiry's id. No digest a request can produce equals
-- 'retired', so a retry under one of these keys is refused as a reused key: it opens no second inquiry and shows nothing of the first.
-- Receipts already in today's form, and every other command, are left alone. Running this again changes nothing.
UPDATE commands
SET response = jsonb_build_object('inquiryId', COALESCE(response->'inquiryId', response->'id')), body_digest = 'retired'
WHERE verb = 'inquiry.create' AND response <> jsonb_build_object('inquiryId', response->'inquiryId');
