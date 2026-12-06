-- Votes from the same network (/24 IPv4, /48 IPv6) within 5 seconds of each
-- other are flagged for review. A flagged vote does not move ratings
-- (elo_applied = 0); an earlier vote it collides with keeps its applied rating
-- but is flagged too, so a reviewer can see both.
ALTER TABLE votes ADD COLUMN subnet_hash TEXT;
ALTER TABLE votes ADD COLUMN flagged INTEGER NOT NULL DEFAULT 0;
ALTER TABLE votes ADD COLUMN elo_applied INTEGER NOT NULL DEFAULT 1;
CREATE INDEX idx_votes_subnet_hash ON votes(subnet_hash, voted_at);
CREATE INDEX idx_votes_flagged ON votes(flagged) WHERE flagged = 1;
