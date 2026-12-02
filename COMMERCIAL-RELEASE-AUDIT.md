# Commercial release audit — 2026-12-02

Status: **NOT CLEARED FOR COMMERCIAL DISTRIBUTION**. This is a preliminary evidence review, not a certification.

Reviewed base commit: `0134cdada3028093ab95ad710825ce0c645f0ea9`.

## Findings

CI/security/desktop release/install smoke passed; mobile and Docker failed: https://github.com/kierantrestain/Voice-suite/actions/runs/46560527440 and https://github.com/kierantrestain/Voice-suite/actions/runs/46560527408. Registry: 73 models, 5 noncommercial/restricted, 68 unreviewed/unknown, all 73 incomplete component closure; zero commercially cleared on available evidence. backend/services/model_licenses.py explicitly disclaims global download/first-use enforcement. Block commercial model deployment until actual runtime paths enforce exact model/asset allowlist and tests demonstrate bypass prevention. Verify AGPL corresponding-source offer on deployed service.

## Mandatory remaining evidence

- Release-specific dependency and asset inventory with verified licence texts and notices; reconcile shipped binaries/images with source and lockfiles.
- Full repository history secret scan, including tags, branches, workflow artifacts/logs; rotate any exposed credentials. No full-history scan was performed in this review.
- Confirm legal entity, contributor/contractor rights and any assignments, prior grants, upstream terms and customer/service agreements. Do not assert unverified ownership.
- Execute clean install, critical end-to-end journeys, security and data protection checks for the exact deployable release. A workflow success alone is not a security clearance.
- Where copyleft applies, publish/offer complete corresponding source of the exact covered release, including required build materials; test the offer from a customer account. See https://www.gnu.org/licenses/gpl-faq.html and https://www.gnu.org/licenses/agpl-3.0.en.html.
- Record actual approval and evidence before distributing or making production-readiness claims. Do not mark any unverified item as passed.

No application or deployment settings were changed by this audit.
