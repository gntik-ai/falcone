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
       CASE WHEN status IN ('succeeded','failed') THEN status ELSE 'other' END, count(*)
FROM function_builds WHERE finished_at IS NOT NULL GROUP BY 1,2
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION record_function_build_terminal_metric() RETURNS trigger AS $$
BEGIN
  IF NEW.finished_at IS NOT NULL THEN
    IF TG_OP = 'UPDATE' THEN
      IF OLD.finished_at IS NOT NULL THEN RETURN NEW; END IF;
    END IF;
    INSERT INTO function_build_metric_totals (language, result, total)
    VALUES (CASE WHEN NEW.language IN ('python','javascript','typescript','go','java','dotnet') THEN NEW.language ELSE 'other' END,
            CASE WHEN NEW.status IN ('succeeded','failed') THEN NEW.status ELSE 'other' END, 1)
    ON CONFLICT (language, result) DO UPDATE SET total = function_build_metric_totals.total + 1;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS function_build_terminal_metric ON function_builds;
CREATE TRIGGER function_build_terminal_metric AFTER INSERT OR UPDATE ON function_builds
  FOR EACH ROW EXECUTE FUNCTION record_function_build_terminal_metric();
COMMIT;
