-- Do not refund site usage when a mailbox is deleted. Seed the upgrade day
-- using the per-mailbox counts still available; never reset an existing total.
CREATE TABLE IF NOT EXISTS outbound_site_usage (
  day DATE PRIMARY KEY,
  sent_count BIGINT NOT NULL CHECK (sent_count >= 0)
);
INSERT INTO outbound_site_usage(day, sent_count)
SELECT CURRENT_DATE, COALESCE(sum(sent_count), 0) FROM outbound_usage WHERE day = CURRENT_DATE
ON CONFLICT (day) DO NOTHING;

INSERT INTO settings(key, value) VALUES
  ('outbound_site_daily_limit', '0'::jsonb),
  ('outbound_queue_paused', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;
