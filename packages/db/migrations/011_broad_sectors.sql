-- Some card-company sectors are broad ("מזון וצריכה" also covers drugstores). Besides its default category,
-- a broad sector lists the other categories it is compatible with. NULL = not filled yet (the seed fills it),
-- an empty list = a narrow sector.
ALTER TABLE card_sector_map ADD COLUMN IF NOT EXISTS also_category_ids uuid[];

-- Results where Gemini was confident and the final category is something else get their own report.
UPDATE ai_scan_results SET kind = 'ai_gap'
 WHERE status = 'open' AND kind <> 'manual_mismatch' AND ai_top IS NOT NULL AND ai_p >= 0.6 AND ai_top IS DISTINCT FROM after_category;

-- Marking a transaction as reviewed did not close its question in the review queue.
UPDATE review_items r SET status = 'resolved', resolved_at = now()
  FROM transactions t
 WHERE t.id = r.txn_id AND t.is_reviewed AND r.status = 'open' AND r.kind IN ('uncategorized', 'income_unclassified', 'low_confidence');
