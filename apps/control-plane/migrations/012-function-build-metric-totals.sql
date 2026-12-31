BEGIN;
-- Serialize installation with terminal transitions and other service startups.
LOCK TABLE function_builds IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE IF NOT EXISTS function_build_metric_totals (
  language TEXT NOT NULL CHECK (language IN ('python','javascript','typescript','go','java','dotnet','other')),
  result TEXT NOT NULL CHECK (result IN ('succeeded','failed','other')),
  total BIGINT NOT NULL CHECK (total >= 0),
  PRIMARY KEY (language, result)
);
INSERT INTO function_build_metric_totals (language, result, total)
SELECT CASE WHEN language IN ('python','javascript','typescript','go','java','dotnet') THEN language ELSE 'other' END,
       CASE WHEN code IN ('FUNCTION_DELETED','SUPERSEDED') THEN 'other'
            WHEN status IN ('succeeded','failed') THEN status ELSE 'other' END, count(*)
FROM function_builds WHERE finished_at IS NOT NULL
  -- Once totals exist, restarting must not seed newly classified buckets again.
  AND NOT EXISTS (SELECT 1 FROM function_build_metric_totals)
GROUP BY 1,2
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION record_function_build_terminal_metric() RETURNS trigger AS $$
DECLARE
  metric_result TEXT;
  routed_targets JSONB;
BEGIN
  IF NEW.finished_at IS NOT NULL THEN
    IF TG_OP = 'UPDATE' THEN
      IF OLD.finished_at IS NOT NULL THEN RETURN NEW; END IF;
    END IF;
    metric_result := CASE WHEN NEW.code IN ('FUNCTION_DELETED','SUPERSEDED') THEN 'other'
                          WHEN NEW.status IN ('succeeded','failed') THEN NEW.status ELSE 'other' END;
    IF TG_OP = 'UPDATE' AND NEW.code = 'FUNCTION_DELETED' THEN
      -- First deployments are routed while preparation is still pending.
      IF OLD.status = 'preparing' AND OLD.revision_id IS NOT NULL THEN
        SELECT targets INTO routed_targets FROM function_route_generations
        WHERE tenant_id=NEW.tenant_id AND workspace_id=NEW.workspace_id AND function_id=NEW.function_id
        ORDER BY generation DESC LIMIT 1;
        IF routed_targets = jsonb_build_array(jsonb_build_object('revision_id', OLD.revision_id, 'weight', 100)) THEN
          metric_result := 'succeeded';
        END IF;
      END IF;
    END IF;
    INSERT INTO function_build_metric_totals (language, result, total)
    VALUES (CASE WHEN NEW.language IN ('python','javascript','typescript','go','java','dotnet') THEN NEW.language ELSE 'other' END,
            metric_result, 1)
    ON CONFLICT (language, result) DO UPDATE SET total = function_build_metric_totals.total + 1;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS function_build_terminal_metric ON function_builds;
CREATE TRIGGER function_build_terminal_metric AFTER INSERT OR UPDATE ON function_builds
  FOR EACH ROW EXECUTE FUNCTION record_function_build_terminal_metric();
COMMIT;
