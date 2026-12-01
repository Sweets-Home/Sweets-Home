ALTER TABLE operations
  DROP CONSTRAINT operations_status_check,
  ADD CONSTRAINT operations_status_check CHECK (status IN ('pending', 'succeeded', 'failed', 'abandoned'));
