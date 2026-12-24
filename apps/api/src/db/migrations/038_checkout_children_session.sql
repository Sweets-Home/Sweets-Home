-- P03-FIX-3: finds the makers of one purchase. The indexes from 006 leave rows out, the undecided ones aside or those without a maker, so
-- a query that names only the purchase read the whole table, which grows with every purchase on the platform.
-- Only the index is added; no stored row changes. Servers from before this migration keep working beside it. It needs nothing from 037.
SET LOCAL lock_timeout = '5s'; -- give up and change nothing rather than queue in front of live traffic

-- While it is built, purchases can be read but none can be registered or decided. CONCURRENTLY cannot run inside a migration's transaction.
CREATE INDEX checkout_children_session ON checkout_children (session_id);
