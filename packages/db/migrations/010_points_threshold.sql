-- Scoring became a split of 100 points. A stored copy of the OLD default suggestion bar (0.5) would now
-- push everything the card sector alone suggests back to "uncategorized" – move it to the new default.
-- A value you changed yourself is left as is.
UPDATE settings SET value = jsonb_set(value, '{tauSuggest}', '0.35') WHERE grp = 'classify' AND (value->>'tauSuggest')::numeric = 0.5;
