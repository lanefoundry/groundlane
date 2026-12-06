-- Rate limiting for match creation: who created each match, as the same
-- daily-salted hash used for votes. Raw IP addresses are never stored.

ALTER TABLE matches ADD COLUMN creator_hash TEXT;

CREATE INDEX idx_matches_creator_hash ON matches(creator_hash, created_at);
