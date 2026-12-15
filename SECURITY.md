# Security Policy

## Supported Versions

| Project | Version | Supported |
| --- | --- | --- |
| Telegram Data Assistant | `1.0.x` | Yes |
| MarketPulse API | `1.0.x` | Yes |
| LedgerClean ETL | `1.0.x` | Yes |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.
Instead, use GitHub **Private Vulnerability Reporting** (Security → Advisories → Report a vulnerability) on `ScriptSmith-star/telegram-data-assistant`.

Include:
- Affected project and file/endpoint/command
- Steps to reproduce or proof of concept (with synthetic data only)
- Estimated impact and suggested fix (if known)

Target response times: acknowledgement within **48 hours**, remediation plan within **7 days**.

## Built-In Security Controls

- **Secrets Hygiene:** No secrets or `.env` files in Git; automated checks via `python scripts/security-check.py`. Logs redact bot tokens, API keys, and `Authorization` headers.
- **Constant-Time Verification:** Telegram webhook secrets use `crypto.timingSafeEqual`; MarketPulse `X-API-Key` uses `hmac.compare_digest`.
- **CSV Formula Injection (CWE-1236):** All three CSV exporters neutralize non-numeric strings starting with `=`, `+`, `-`, `@`, `\t`, or `\r`.
- **PII Protection:** LedgerClean ETL masks emails (`s***r@n***.example`) and stores salted SHA-256 `customer_hash` values in `dim_customers` / `fact_orders`. Raw CSV uploads in the bot are never persisted to disk.
- **Input & Resource Limits:** Strict file size limits (1 MB bot / 2 MB API), binary/UTF-8 checks, row caps (100k), filename sanitization, and per-IP token-bucket rate limiting (`429` + `Retry-After`).
- **Least-Privilege Containers:** All three Dockerfiles execute under a dedicated non-root `USER`.
- **Error Handling:** Users receive friendly messages with reference IDs (`ERR-XXXXXX` / `MP-XXXXXX`); stack traces are never exposed externally.
