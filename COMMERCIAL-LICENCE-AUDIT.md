# Commercial licence audit

**Release clearance: NO.** The checks below apply to the candidate source tree. A verified commercial package and complete release-specific inventory are pending.

## Candidate and evidence

- Default branch and PR base `main` at [`0134cdada3028093ab95ad710825ce0c645f0ea9`](https://github.com/kierantrestain/Voice-suite/tree/0134cdada3028093ab95ad710825ce0c645f0ea9).
- Compliance candidate inspected at [`5c741138c7da38a528aacc777149d2a39c8835ea`](https://github.com/kierantrestain/Voice-suite/tree/5c741138c7da38a528aacc777149d2a39c8835ea), [PR #10](https://github.com/kierantrestain/Voice-suite/pull/10).
- Candidate source version `0.6.1`.
- [Earlier release audit](COMMERCIAL-RELEASE-AUDIT.md) and [product licensing policy](PRODUCT-LICENSING.md).

[VoiceStudio attribution and AGPL terms](LICENSE-NOTICE.md), [model licence registry](backend/config/model_licenses.json), [dynamic asset records](docs/licensing/model-license-data.json), [Python lock](uv.lock) and [JavaScript lock](bun.lock). The existing audit records zero commercially cleared models.

[Python CycloneDX lockfile inventory](sbom.uv-lock.cdx.json) enumerates 297 non-development locked Python components across extras and platforms. Electron, mobile, container and model artifacts require additional inventories tied to an actual release.

## Commercial distribution permissions

| Hosted SaaS | Paid licence | Private deployment | White-label | Required notices | Overall |
| --- | --- | --- | --- | --- | --- |
| NO | NO | NO | NO | NO | NO |

The operator-locked backend now refuses startup, and its acceptance checks reject all model identities in commercial mode. Engineering must enforce exact model and artifact allowlisting across direct Python SDK use, native iOS and Android inference, alternate workers, downloads and locally supplied assets, then verify bypass prevention. Rights must be verified for exact weights, tokenizers and ancillary artifacts, including inference, redistribution and output rights. Engineering must verify an AGPL corresponding-source offer on the deployed service and fulfil binary distribution notices and source obligations.

## Model evidence

The registry covers 73 model entries and includes separately tracked dynamic assets. Model cards, licence identifiers and acceptance prompts alone provide insufficient evidence of rights for every downloaded artifact. The existing registry is the starting point for exact revisions and artifact closure.
