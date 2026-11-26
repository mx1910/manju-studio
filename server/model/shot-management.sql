ALTER TABLE manju_domain.shots
  ADD COLUMN origin text CHECK (origin IN ('manual')),
  ADD COLUMN archived_at timestamptz,
  ADD COLUMN display_order integer CHECK (display_order > 0);
