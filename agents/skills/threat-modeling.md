# Threat modeling
<!-- msn:skill version=1.0.0 keywords="auth, authentication, authorization, secret, token, trust boundary, pii" -->

Apply STRIDE to every changed trust boundary before implementation of sensitive work.

## Guidance
- Draw the data flow and mark trust boundaries.
- For each boundary list spoofing, tampering, repudiation, information disclosure, denial of service and elevation threats.
- Rate each threat and attach a mitigation or an accepted-risk owner.
