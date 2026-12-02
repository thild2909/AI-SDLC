package sandbox

import (
	"context"
	"fmt"
	"net"

	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// Egress NetworkPolicy checks (docs/04 §2.1). Existence alone is not enough: a policy edited to allow `0.0.0.0/0`
// would silently turn the egress proxy into an optional hop. Before creating a pod the driver validates:
//   - the base policy (EgressPolicy) selects harness pods, declares Egress and allows NO egress (default deny);
//   - for proxy-mode pods, the proxy policy (EgressProxyPolicy, default "<EgressPolicy>-proxy") selects
//     msn.io/egress=proxy pods and every egress rule is port-restricted and goes only to selected pods (the egress
//     proxy / DNS) or to narrow ipBlocks (an external proxy) — never a /0, never without ports.

func (k *KubernetesDriver) proxyPolicyName() string {
	if k.o.EgressProxyPolicy != "" {
		return k.o.EgressProxyPolicy
	}
	return k.o.EgressPolicy + "-proxy"
}

// checkEgressPolicies fetches and validates the sandbox NetworkPolicies (no-op when EgressPolicy is "").
func (k *KubernetesDriver) checkEgressPolicies(ctx context.Context, proxyMode bool) error {
	if k.o.EgressPolicy == "" {
		return nil
	}
	ns := k.o.Namespace
	base, err := k.cs.NetworkingV1().NetworkPolicies(ns).Get(ctx, k.o.EgressPolicy, metav1.GetOptions{})
	if err != nil {
		return herr.Wrap(herr.PlatformBlocked, err, "egress NetworkPolicy %s/%s missing: refusing to create an unrestricted pod", ns, k.o.EgressPolicy)
	}
	if err := ValidateBaseEgressPolicy(base); err != nil {
		return herr.Wrap(herr.PlatformBlocked, err, "egress NetworkPolicy %s/%s", ns, k.o.EgressPolicy)
	}
	if !proxyMode {
		return nil
	}
	name := k.proxyPolicyName()
	pp, err := k.cs.NetworkingV1().NetworkPolicies(ns).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return herr.Wrap(herr.PlatformBlocked, err, "egress-proxy NetworkPolicy %s/%s missing: proxy-mode sandbox would have no route to the egress proxy", ns, name)
	}
	if err := ValidateProxyEgressPolicy(pp); err != nil {
		return herr.Wrap(herr.PlatformBlocked, err, "egress-proxy NetworkPolicy %s/%s", ns, name)
	}
	return nil
}

func hasEgressType(p *networkingv1.NetworkPolicy) bool {
	for _, t := range p.Spec.PolicyTypes {
		if t == networkingv1.PolicyTypeEgress {
			return true
		}
	}
	return false
}

// ValidateBaseEgressPolicy: selects harness-managed pods (or all pods) and denies all egress.
func ValidateBaseEgressPolicy(p *networkingv1.NetworkPolicy) error {
	if !hasEgressType(p) {
		return fmt.Errorf("does not declare policyTypes Egress")
	}
	sel := p.Spec.PodSelector.MatchLabels
	if len(sel) > 0 && (len(sel) != 1 || sel[LabelManagedBy] != ManagedByValue) {
		return fmt.Errorf("must select all pods or %s=%s", LabelManagedBy, ManagedByValue)
	}
	if len(p.Spec.PodSelector.MatchExpressions) > 0 {
		return fmt.Errorf("must not use matchExpressions")
	}
	if len(p.Spec.Egress) > 0 {
		return fmt.Errorf("must allow no egress (default deny), found %d egress rule(s)", len(p.Spec.Egress))
	}
	return nil
}

// ValidateProxyEgressPolicy: selects msn.io/egress=proxy pods; every rule has ports; peers are pod/namespace selectors
// or ipBlocks no wider than /8 (v4) or /32 (v6) — never "anywhere".
func ValidateProxyEgressPolicy(p *networkingv1.NetworkPolicy) error {
	if !hasEgressType(p) {
		return fmt.Errorf("does not declare policyTypes Egress")
	}
	if p.Spec.PodSelector.MatchLabels[LabelEgress] != "proxy" {
		return fmt.Errorf("must select pods labelled %s=proxy", LabelEgress)
	}
	if len(p.Spec.Egress) == 0 {
		return fmt.Errorf("opens no egress (the egress proxy is unreachable)")
	}
	for i, r := range p.Spec.Egress {
		if len(r.Ports) == 0 {
			return fmt.Errorf("egress rule %d allows all ports", i)
		}
		if len(r.To) == 0 {
			return fmt.Errorf("egress rule %d allows all destinations", i)
		}
		for j, peer := range r.To {
			if peer.IPBlock != nil {
				_, n, err := net.ParseCIDR(peer.IPBlock.CIDR)
				if err != nil {
					return fmt.Errorf("egress rule %d peer %d: invalid CIDR %q", i, j, peer.IPBlock.CIDR)
				}
				ones, bits := n.Mask.Size()
				if (bits == 32 && ones < 8) || (bits == 128 && ones < 32) {
					return fmt.Errorf("egress rule %d peer %d: CIDR %s is too wide for an egress-proxy route", i, j, peer.IPBlock.CIDR)
				}
				continue
			}
			if peer.PodSelector == nil && peer.NamespaceSelector != nil {
				return fmt.Errorf("egress rule %d peer %d selects whole namespaces", i, j)
			}
			if peer.PodSelector != nil && len(peer.PodSelector.MatchLabels) == 0 && len(peer.PodSelector.MatchExpressions) == 0 {
				return fmt.Errorf("egress rule %d peer %d selects every pod", i, j)
			}
		}
	}
	return nil
}
