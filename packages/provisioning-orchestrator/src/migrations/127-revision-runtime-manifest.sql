-- Nullable for historical revisions and callers with native alpha disabled.
-- The existing preserve_revision trigger prohibits replacement, attachment later,
-- or removal: a manifest can only be supplied in the revision INSERT.
ALTER TABLE function_revisions ADD COLUMN IF NOT EXISTS runtime_manifest JSONB;
DO $$ BEGIN
IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'function_revisions'::regclass
  AND conname = 'runtime_manifest_digest') THEN
ALTER TABLE function_revisions ADD CONSTRAINT runtime_manifest_digest CHECK (
  runtime_manifest IS NULL OR (
    jsonb_typeof(runtime_manifest) = 'object'
    AND runtime_manifest ? 'artifactDigest'
    AND jsonb_typeof(runtime_manifest->'artifactDigest') = 'string'
    AND record ? 'artifact_digest'
    AND runtime_manifest->>'artifactDigest' = record->>'artifact_digest'
  )
);
END IF;
END $$;

-- down
-- Keep immutable runtime manifests as inert data when consumers are reverted.
