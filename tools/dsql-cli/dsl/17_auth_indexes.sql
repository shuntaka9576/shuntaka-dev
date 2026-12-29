-- auth スキーマの索引（DSQL は ASYNC で作る）
CREATE INDEX ASYNC IF NOT EXISTS idx_session_user_id ON auth.session ("userId");

CREATE INDEX ASYNC IF NOT EXISTS idx_account_user_id ON auth.account ("userId");

CREATE INDEX ASYNC IF NOT EXISTS idx_verification_identifier ON auth.verification (identifier);

CREATE INDEX ASYNC IF NOT EXISTS idx_passkey_user_id ON auth.passkey ("userId");

CREATE INDEX ASYNC IF NOT EXISTS idx_passkey_credential_id ON auth.passkey ("credentialID");
