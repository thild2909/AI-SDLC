package main

import (
	"errors"
	"fmt"
	"log/slog"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
)

// wireSandboxSecurity configures image signature verification (cosign) and per-sandbox egress registration.
//
//   - cosign: MSN_HARNESS_COSIGN_KEY or MSN_HARNESS_COSIGN_IDENTITY(_REGEXP) + MSN_HARNESS_COSIGN_OIDC_ISSUER ⇒ every
//     sandbox image is verified (fail closed). Unconfigured ⇒ digest pinning only, with a startup warning; with
//     MSN_HARNESS_REQUIRE_SIGNED_IMAGES=true an unconfigured verifier is a startup error.
//   - egress: MSN_HARNESS_EGRESS_ADMIN_URL ⇒ proxy-mode sandboxes are registered with the egress proxy (per-sandbox
//     rules + credential, deny by default). Unset with a proxy URL ⇒ static-allowlist fallback, warned; with
//     MSN_HARNESS_REQUIRE_EGRESS_ENFORCEMENT=true that is a startup error.
func wireSandboxSecurity(mo *sandbox.ManagerOptions, eg sandbox.EgressEnv, proxyURL string, log *slog.Logger) error {
	co, requireSigned, err := sandbox.CosignOptionsFromEnv()
	if err != nil {
		return err
	}
	switch {
	case co.Configured():
		v, err := sandbox.NewCosignVerifier(co)
		if err != nil {
			return fmt.Errorf("image signature verification: %w", err)
		}
		mo.VerifyImage = v
		log.Info("sandbox image signatures verified with cosign", "key", co.Key != "", "keyless_issuer", co.CertOIDCIssuer)
	case requireSigned:
		return errors.New("MSN_HARNESS_REQUIRE_SIGNED_IMAGES=true but no MSN_HARNESS_COSIGN_KEY / MSN_HARNESS_COSIGN_IDENTITY configured")
	default:
		log.Warn("sandbox image signatures are NOT verified (set MSN_HARNESS_COSIGN_KEY or a keyless identity): digest pinning only")
	}

	switch {
	case eg.AdminURL != "":
		mo.Egress = &sandbox.HTTPEgressRegistrar{BaseURL: eg.AdminURL, Token: eg.AdminToken}
		if proxyURL == "" {
			log.Warn("MSN_HARNESS_EGRESS_ADMIN_URL set without MSN_HARNESS_EGRESS_PROXY_URL: proxy-mode sandboxes get no network")
		}
		log.Info("per-sandbox egress enforcement enabled", "admin", eg.AdminURL, "tls_interception_ca", eg.CAFile != "" || eg.CAConfigMap != "")
	case proxyURL != "" && eg.Require:
		return errors.New("MSN_HARNESS_REQUIRE_EGRESS_ENFORCEMENT=true but MSN_HARNESS_EGRESS_ADMIN_URL is not set")
	case proxyURL != "":
		log.Warn("egress proxy without per-sandbox registration (MSN_HARNESS_EGRESS_ADMIN_URL unset): profile egress rules are attested but not enforced per sandbox")
	}
	return nil
}
