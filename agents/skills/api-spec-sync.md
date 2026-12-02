# API spec sync
<!-- msn:skill version=1.0.0 keywords="openapi, api spec, contract drift, endpoint, request schema, response schema" paths="**/openapi*, **/routes/**, **/controllers/**, **/api/**" -->

Publish the API that was actually built (api-spec@1) so consumers build against reality, and keep it in line with the approved contract.

## Guidance
- api-spec@1 is an OpenAPI 3 subset: `paths` → method → `summary`, `security`, `request_body` (JSON Schema), `responses` (status → JSON Schema); `security_schemes` names the auth.
- Derive it from the code you wrote (routes, handlers, validators), not from the contract: it must describe what a client will really see.
- Every endpoint of the approved interface contract must still exist with the same request/response shape; removing or changing one is a contract change that needs a design review, not a silent edit.
- Additional endpoints are allowed but are reported for review.
- Consumers (frontend, QA, test planning, docs) use the actual spec; a supervisor compares their calls with it.
