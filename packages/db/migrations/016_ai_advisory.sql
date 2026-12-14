-- An opinion about a transaction you already approved is shown in the AI report, and the engine never weighs it.
ALTER TABLE ai_opinions ADD COLUMN IF NOT EXISTS advisory boolean NOT NULL DEFAULT false;
