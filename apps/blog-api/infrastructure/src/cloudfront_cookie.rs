//! CloudFront の署名付き Cookie（custom policy）を確かめる。
//!
//! /api/admin/* は CloudFront が key group の公開鍵で先に確かめるが、blog-api だけでも閉じるように、
//! 同じ公開鍵で確かめ直す（CloudFront の設定を誤って外したときの備え）。Cookie を発行するのは apps/auth。
//! 形式: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-setting-signed-cookie-custom-policy.html

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use chrono::{DateTime, Utc};
use rsa::PublicKey;
use rsa::pkcs1v15::{Signature, VerifyingKey};
use rsa::pkcs8::DecodePublicKey;
use rsa::signature::Verifier;
use serde::Deserialize;

pub const POLICY_COOKIE: &str = "CloudFront-Policy";
pub const SIGNATURE_COOKIE: &str = "CloudFront-Signature";
pub const HASH_ALGORITHM_COOKIE: &str = "CloudFront-Hash-Algorithm";

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum CookieError {
    #[error("signed cookies are missing")]
    Missing,
    #[error("signed cookies are malformed")]
    Malformed,
    #[error("signature does not match")]
    BadSignature,
    #[error("policy has expired")]
    Expired,
    #[error("policy does not cover this resource")]
    WrongResource,
}

#[derive(Clone)]
pub struct CloudFrontCookieVerifier {
    key: PublicKey,
}

impl std::fmt::Debug for CloudFrontCookieVerifier {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("CloudFrontCookieVerifier")
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Policy {
    #[serde(rename = "Statement")]
    statement: Vec<Statement>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Statement {
    #[serde(rename = "Resource")]
    resource: String,
    #[serde(rename = "Condition")]
    condition: Condition,
}

// IpAddress などほかの条件は blog-api では確かめられないので、あれば読めない形として断る
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Condition {
    #[serde(rename = "DateLessThan")]
    date_less_than: EpochTime,
    #[serde(rename = "DateGreaterThan")]
    date_greater_than: Option<EpochTime>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EpochTime {
    #[serde(rename = "AWS:EpochTime")]
    epoch: i64,
}

/// CloudFront の Cookie で使う base64（`+` `=` `/` を `-` `_` `~` に置き換えたもの）を戻す
fn decode_cloudfront_base64(value: &str) -> Option<Vec<u8>> {
    let standard: String = value
        .chars()
        .map(|c| match c {
            '-' => '+',
            '_' => '=',
            '~' => '/',
            c => c,
        })
        .collect();
    STANDARD.decode(standard).ok()
}

impl CloudFrontCookieVerifier {
    /// 公開鍵（`-----BEGIN PUBLIC KEY-----` の PEM）から作る
    pub fn from_public_key_pem(pem: &str) -> Result<Self, anyhow::Error> {
        let body: String = pem
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty() && !line.starts_with("-----"))
            .collect();
        let der = STANDARD
            .decode(body)
            .map_err(|_| anyhow::anyhow!("public key PEM is not valid base64"))?;
        let key = PublicKey::from_public_key_der(&der)
            .map_err(|_| anyhow::anyhow!("public key is not an RSA SubjectPublicKeyInfo"))?;
        Ok(Self { key })
    }

    /// Cookie を確かめる。`cookie` は名前から値を引く関数。`resource_path` は `/api/admin/*` のような、
    /// policy の Resource の末尾（スキームとホストを除いた部分）
    pub fn verify<'a>(
        &self,
        cookie: impl Fn(&str) -> Option<&'a str>,
        resource_path: &str,
        now: DateTime<Utc>,
    ) -> Result<(), CookieError> {
        let policy_b64 = cookie(POLICY_COOKIE).ok_or(CookieError::Missing)?;
        let signature_b64 = cookie(SIGNATURE_COOKIE).ok_or(CookieError::Missing)?;
        let policy_json = decode_cloudfront_base64(policy_b64).ok_or(CookieError::Malformed)?;
        let signature = decode_cloudfront_base64(signature_b64).ok_or(CookieError::Malformed)?;
        let signature =
            Signature::try_from(signature.as_slice()).map_err(|_| CookieError::Malformed)?;

        // Hash-Algorithm が無ければ SHA1（CloudFront の既定）
        let verified =
            match cookie(HASH_ALGORITHM_COOKIE) {
                None | Some("SHA1") => VerifyingKey::<sha1::Sha1>::new(self.key.clone())
                    .verify(&policy_json, &signature),
                Some("SHA256") => VerifyingKey::<sha2::Sha256>::new(self.key.clone())
                    .verify(&policy_json, &signature),
                Some(_) => return Err(CookieError::Malformed),
            };
        verified.map_err(|_| CookieError::BadSignature)?;

        let policy: Policy =
            serde_json::from_slice(&policy_json).map_err(|_| CookieError::Malformed)?;
        let [statement] = policy.statement.as_slice() else {
            return Err(CookieError::Malformed);
        };
        if !resource_matches(&statement.resource, resource_path) {
            return Err(CookieError::WrongResource);
        }
        let now = now.timestamp();
        if now >= statement.condition.date_less_than.epoch {
            return Err(CookieError::Expired);
        }
        if let Some(not_before) = &statement.condition.date_greater_than
            && now <= not_before.epoch
        {
            return Err(CookieError::Expired);
        }
        Ok(())
    }
}

/// Resource が `https://<host><resource_path>` か（手元の開発では `http://localhost:<port>` も許す）
fn resource_matches(resource: &str, resource_path: &str) -> bool {
    let Some(origin) = resource.strip_suffix(resource_path) else {
        return false;
    };
    let host = if let Some(host) = origin.strip_prefix("https://") {
        host
    } else if let Some(host) = origin.strip_prefix("http://") {
        if !(host == "localhost" || host.starts_with("localhost:")) {
            return false;
        }
        host
    } else {
        return false;
    };
    !host.is_empty() && !host.contains(['/', '*', '?'])
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use rsa::pkcs1v15::SigningKey;
    use rsa::pkcs8::EncodePublicKey;
    use rsa::signature::{SignatureEncoding, Signer};
    use rsa::{Generate, PrivateKey};
    use std::collections::HashMap;
    use std::sync::OnceLock;

    // テストのたびに作る鍵（ファイルにもソースにも置かない）
    fn key() -> &'static PrivateKey {
        static KEY: OnceLock<PrivateKey> = OnceLock::new();
        KEY.get_or_init(PrivateKey::generate)
    }

    fn public_pem(key: &PrivateKey) -> String {
        let der = key.to_public_key().to_public_key_der().unwrap();
        let body = STANDARD.encode(der.as_bytes());
        let lines: Vec<&str> = body
            .as_bytes()
            .chunks(64)
            .map(|c| std::str::from_utf8(c).unwrap())
            .collect();
        format!(
            "-----BEGIN PUBLIC KEY-----\n{}\n-----END PUBLIC KEY-----\n",
            lines.join("\n")
        )
    }

    fn cloudfront_base64(bytes: &[u8]) -> String {
        STANDARD
            .encode(bytes)
            .chars()
            .map(|c| match c {
                '+' => '-',
                '=' => '_',
                '/' => '~',
                c => c,
            })
            .collect()
    }

    fn now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 29, 0, 0, 0).unwrap()
    }

    fn policy(resource: &str, expires: i64) -> String {
        format!(
            r#"{{"Statement":[{{"Resource":"{resource}","Condition":{{"DateLessThan":{{"AWS:EpochTime":{expires}}}}}}}]}}"#
        )
    }

    /// apps/auth と同じ形の Cookie を作る
    fn cookies(
        policy: &str,
        algorithm: Option<&str>,
        signer: &PrivateKey,
    ) -> HashMap<String, String> {
        let signature = match algorithm {
            Some("SHA256") => SigningKey::<sha2::Sha256>::new(signer.clone())
                .sign(policy.as_bytes())
                .to_vec(),
            _ => SigningKey::<sha1::Sha1>::new(signer.clone())
                .sign(policy.as_bytes())
                .to_vec(),
        };
        let mut map = HashMap::from([
            (
                POLICY_COOKIE.to_string(),
                cloudfront_base64(policy.as_bytes()),
            ),
            (SIGNATURE_COOKIE.to_string(), cloudfront_base64(&signature)),
            (
                "CloudFront-Key-Pair-Id".to_string(),
                "K2EXAMPLE".to_string(),
            ),
        ]);
        if let Some(a) = algorithm {
            map.insert(HASH_ALGORITHM_COOKIE.to_string(), a.to_string());
        }
        map
    }

    fn verify(map: &HashMap<String, String>) -> Result<(), CookieError> {
        let verifier = CloudFrontCookieVerifier::from_public_key_pem(&public_pem(key())).unwrap();
        verifier.verify(
            |name| map.get(name).map(String::as_str),
            "/api/admin/*",
            now(),
        )
    }

    const SITE: &str = "https://shuntaka.dev/api/admin/*";

    #[test]
    fn accepts_sha256_and_sha1_signatures() {
        let expires = now().timestamp() + 600;
        assert_eq!(
            verify(&cookies(&policy(SITE, expires), Some("SHA256"), key())),
            Ok(())
        );
        assert_eq!(
            verify(&cookies(&policy(SITE, expires), None, key())),
            Ok(())
        );
        assert_eq!(
            verify(&cookies(&policy(SITE, expires), Some("SHA1"), key())),
            Ok(())
        );
    }

    #[test]
    fn rejects_missing_cookies() {
        assert_eq!(verify(&HashMap::new()), Err(CookieError::Missing));
        let mut map = cookies(
            &policy(SITE, now().timestamp() + 600),
            Some("SHA256"),
            key(),
        );
        map.remove(SIGNATURE_COOKIE);
        assert_eq!(verify(&map), Err(CookieError::Missing));
    }

    #[test]
    fn rejects_a_signature_from_another_key() {
        let other = PrivateKey::generate();
        let map = cookies(
            &policy(SITE, now().timestamp() + 600),
            Some("SHA256"),
            &other,
        );
        assert_eq!(verify(&map), Err(CookieError::BadSignature));
    }

    #[test]
    fn rejects_a_tampered_policy() {
        let mut map = cookies(
            &policy(SITE, now().timestamp() + 600),
            Some("SHA256"),
            key(),
        );
        let longer = policy(SITE, now().timestamp() + 600_000);
        map.insert(
            POLICY_COOKIE.to_string(),
            cloudfront_base64(longer.as_bytes()),
        );
        assert_eq!(verify(&map), Err(CookieError::BadSignature));
    }

    #[test]
    fn rejects_a_hash_algorithm_that_does_not_match() {
        let mut map = cookies(
            &policy(SITE, now().timestamp() + 600),
            Some("SHA256"),
            key(),
        );
        map.insert(HASH_ALGORITHM_COOKIE.to_string(), "SHA1".to_string());
        assert_eq!(verify(&map), Err(CookieError::BadSignature));
        map.insert(HASH_ALGORITHM_COOKIE.to_string(), "MD5".to_string());
        assert_eq!(verify(&map), Err(CookieError::Malformed));
    }

    #[test]
    fn rejects_an_expired_policy() {
        let map = cookies(&policy(SITE, now().timestamp()), Some("SHA256"), key());
        assert_eq!(verify(&map), Err(CookieError::Expired));
    }

    #[test]
    fn rejects_a_policy_for_another_resource() {
        let expires = now().timestamp() + 600;
        for resource in [
            "https://shuntaka.dev/materials/*",
            "https://shuntaka.dev/*",
            "https://*/api/admin/*",
            "http://shuntaka.dev/api/admin/*",
            "https://evil.example/x/api/admin/*",
        ] {
            let map = cookies(&policy(resource, expires), Some("SHA256"), key());
            assert_eq!(verify(&map), Err(CookieError::WrongResource), "{resource}");
        }
        let local = cookies(
            &policy("http://localhost:43000/api/admin/*", expires),
            None,
            key(),
        );
        assert_eq!(verify(&local), Ok(()));
    }

    #[test]
    fn rejects_conditions_it_cannot_check() {
        let with_ip = format!(
            r#"{{"Statement":[{{"Resource":"{SITE}","Condition":{{"DateLessThan":{{"AWS:EpochTime":{}}},"IpAddress":{{"AWS:SourceIp":"192.0.2.0/24"}}}}}}]}}"#,
            now().timestamp() + 600
        );
        let map = cookies(&with_ip, Some("SHA256"), key());
        assert_eq!(verify(&map), Err(CookieError::Malformed));
    }

    #[test]
    fn rejects_a_public_key_that_is_not_rsa_pem() {
        assert!(CloudFrontCookieVerifier::from_public_key_pem("not a key").is_err());
    }
}
