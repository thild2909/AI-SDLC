# Privacy review
<!-- msn:skill version=1.0.0 keywords="pii, personal data, gdpr, consent, retention, erasure, access control, audit, privacy" paths="**/migrations/**, **/models/**, **/auth/**" -->

Review changes against data-protection obligations: lawful, minimal, protected, deletable and auditable personal data.

## Guidance
- Inventory personal data: field, purpose, legal basis, retention, who can read it.
- Minimisation: collect only what an acceptance criterion needs; no personal data in logs, events, analytics or test fixtures.
- Data-subject rights: access/export and erasure paths exist where required; erasure covers backups and derived stores or documents the gap.
- Consent: recorded with version and timestamp; withdrawal stops processing.
- Access control: every new operation checks permissions server-side; tenant isolation is preserved; privileged actions are audit-logged with actor, time and target.
- Retention: each new store of personal data names its retention period and deletion job.
