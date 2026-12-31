-- Additive storage only. Keep tables, contracts and history when reverting consumers.
-- This validator implements the keywords used by the pinned revision schemas.
CREATE OR REPLACE FUNCTION falcone_revision_schema_valid(value JSONB, spec JSONB)
RETURNS BOOLEAN LANGUAGE plpgsql IMMUTABLE SET search_path FROM CURRENT AS $$
DECLARE item JSONB; key TEXT; matches INTEGER;
BEGIN
  IF spec IS NULL THEN RETURN true; END IF;
  IF spec ? 'type' AND jsonb_typeof(value) IS DISTINCT FROM spec->>'type' THEN RETURN false; END IF;
  IF spec ? 'const' AND value IS DISTINCT FROM spec->'const' THEN RETURN false; END IF;
  IF spec ? 'enum' AND NOT (spec->'enum' @> jsonb_build_array(value)) THEN RETURN false; END IF;
  IF spec ? 'minLength' AND length(value #>> '{}') < (spec->>'minLength')::INTEGER THEN RETURN false; END IF;
  IF spec ? 'pattern' AND NOT (value #>> '{}' ~ (spec->>'pattern')) THEN RETURN false; END IF;
  IF spec ? 'required' THEN
    FOR item IN SELECT jsonb_array_elements(spec->'required') LOOP
      IF NOT (value ? (item #>> '{}')) THEN RETURN false; END IF;
    END LOOP;
  END IF;
  IF jsonb_typeof(value) = 'object' THEN
    FOR key, item IN SELECT * FROM jsonb_each(value) LOOP
      IF spec->'additionalProperties' = 'false'::JSONB AND NOT (spec->'properties' ? key) THEN RETURN false; END IF;
      IF spec->'properties' ? key AND NOT falcone_revision_schema_valid(item, spec->'properties'->key) THEN RETURN false; END IF;
    END LOOP;
  END IF;
  IF spec ? 'oneOf' THEN
    matches := 0;
    FOR item IN SELECT jsonb_array_elements(spec->'oneOf') LOOP
      IF falcone_revision_schema_valid(value, item) THEN matches := matches + 1; END IF;
    END LOOP;
    IF matches <> 1 THEN RETURN false; END IF;
  END IF;
  IF spec ? 'allOf' THEN
    FOR item IN SELECT jsonb_array_elements(spec->'allOf') LOOP
      IF NOT falcone_revision_schema_valid(value, item) THEN RETURN false; END IF;
    END LOOP;
  END IF;
  IF spec ? 'if' AND falcone_revision_schema_valid(value, spec->'if') THEN
    IF NOT falcone_revision_schema_valid(value, spec->'then') THEN RETURN false; END IF;
  END IF;
  RETURN true;
END $$;

CREATE TABLE IF NOT EXISTS function_revisions (
  tenant_id TEXT NOT NULL CHECK (tenant_id <> ''),
  workspace_id TEXT NOT NULL CHECK (workspace_id <> ''),
  function_id TEXT NOT NULL CHECK (function_id <> ''),
  revision_id TEXT NOT NULL CHECK (revision_id <> ''),
  contract_version TEXT NOT NULL CHECK (contract_version IN ('v1', 'v2')),
  contract_uri TEXT NOT NULL,
  contract_sha256 TEXT NOT NULL,
  producer_commit TEXT NOT NULL,
  identity_digest TEXT,
  record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, workspace_id, function_id, revision_id),
  CHECK (record->>'tenant_id' = tenant_id AND record->>'workspace_id' = workspace_id
    AND record->>'function_id' = function_id AND record->>'revision_id' = revision_id),
  CHECK (contract_uri = 'https://falcone.dev/contracts/serverless/revision-record/' || contract_version),
  CHECK (contract_version = 'v1' AND identity_digest IS NULL OR
    contract_version = 'v2' AND identity_digest IS NOT NULL AND identity_digest ~ '^[0-9a-f]{64}$')
);

CREATE OR REPLACE FUNCTION falcone_preserve_revision_history()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Revision and route history is immutable' USING ERRCODE = '23514';
END $$;
DROP TRIGGER IF EXISTS preserve_revision ON function_revisions;
CREATE TRIGGER preserve_revision BEFORE UPDATE OR DELETE ON function_revisions
FOR EACH ROW EXECUTE FUNCTION falcone_preserve_revision_history();

CREATE TABLE IF NOT EXISTS function_route_generations (
  tenant_id TEXT NOT NULL CHECK (tenant_id <> ''),
  workspace_id TEXT NOT NULL CHECK (workspace_id <> ''),
  function_id TEXT NOT NULL CHECK (function_id <> ''),
  generation BIGINT NOT NULL CHECK (generation > 0 AND generation <= 9007199254740991),
  targets JSONB NOT NULL CHECK (jsonb_typeof(targets) = 'array'),
  previous_targets JSONB NOT NULL CHECK (jsonb_typeof(previous_targets) = 'array'),
  cross_mode_opt_in BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, workspace_id, function_id, generation)
);
DROP TRIGGER IF EXISTS preserve_route_generation ON function_route_generations;
CREATE TRIGGER preserve_route_generation BEFORE UPDATE OR DELETE ON function_route_generations
FOR EACH ROW EXECUTE FUNCTION falcone_preserve_revision_history();

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'function_revisions'::regclass AND conname = 'revision_v1_contract') THEN
    ALTER TABLE function_revisions ADD CONSTRAINT revision_v1_contract CHECK (contract_version <> 'v1' OR (contract_sha256 = '985d8d47e86a664980f274b62324171dcbcb74e43e5114ba27d1ac0535c800d8' AND falcone_revision_schema_valid(record, '{"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://falcone.dev/contracts/serverless/revision-record/v1","title":"Revision record v1","type":"object","additionalProperties":false,"required":["revision_id","function_id","tenant_id","workspace_id","runtime_mode"],"properties":{"revision_id":{"type":"string","minLength":1},"function_id":{"type":"string","minLength":1},"tenant_id":{"type":"string","minLength":1},"workspace_id":{"type":"string","minLength":1},"runtime_mode":{"type":"string","enum":["wasm","oci"]}}}'::JSONB)));
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'function_revisions'::regclass AND conname = 'revision_v2_contract') THEN
    ALTER TABLE function_revisions ADD CONSTRAINT revision_v2_contract CHECK (contract_version <> 'v2' OR (contract_sha256 = 'b94fc1deca8d1219fd048fc7239734f084a9a7dcd0305f09aa1ba45c4eb2926e' AND falcone_revision_schema_valid(record, '{"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://falcone.dev/contracts/serverless/revision-record/v2","type":"object","additionalProperties":false,"required":["revision_id","function_id","tenant_id","workspace_id","runtime_mode","code_digest","profile","engine_version","wasi_version","interface_version","effective_config","base","artifact_digest","sbom_ref","provenance_ref"],"properties":{"revision_id":{"type":"string","minLength":1},"function_id":{"type":"string","minLength":1},"tenant_id":{"type":"string","minLength":1},"workspace_id":{"type":"string","minLength":1},"runtime_mode":{"enum":["wasm","oci"]},"code_digest":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"},"profile":{"type":"string","minLength":1},"engine_version":{"type":"string","minLength":1},"wasi_version":{"type":"string","minLength":1},"interface_version":{"type":"string","minLength":1},"effective_config":{"type":"object"},"base":{"oneOf":[{"type":"object","additionalProperties":false,"required":["kind","id","digest"],"properties":{"kind":{"const":"catalog"},"id":{"type":"string","pattern":"^[^@]+@[^@]+$"},"digest":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"}}},{"type":"object","additionalProperties":false,"required":["kind","image_digest","signer_identity","attestation_ref"],"properties":{"kind":{"const":"byo"},"image_digest":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"},"signer_identity":{"type":"string","minLength":1},"attestation_ref":{"type":"string","minLength":1}}}]},"artifact_digest":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"},"sbom_ref":{"type":"string","minLength":1},"provenance_ref":{"type":"string","minLength":1},"function_image_digest":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"}},"allOf":[{"if":{"properties":{"runtime_mode":{"const":"oci"}},"required":["runtime_mode"]},"then":{"required":["function_image_digest"],"properties":{"function_image_digest":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"}}}}]}'::JSONB) AND producer_commit = '23b0b5f2cf4495931762fc49c042d7c10df78256'));
  END IF;
END $$;

-- down
-- Retain all schema and rows. Roll back consumers and fix forward.
