package sandbox

import (
	"context"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// baseEgressPolicy mirrors deploy/helm/msn-exec/templates/sandbox.yaml: default deny for harness pods.
func baseEgressPolicy() *networkingv1.NetworkPolicy {
	return &networkingv1.NetworkPolicy{ObjectMeta: metav1.ObjectMeta{Name: "msn-sandbox-egress", Namespace: k8sNS},
		Spec: networkingv1.NetworkPolicySpec{PodSelector: metav1.LabelSelector{MatchLabels: map[string]string{LabelManagedBy: ManagedByValue}},
			PolicyTypes: []networkingv1.PolicyType{networkingv1.PolicyTypeIngress, networkingv1.PolicyTypeEgress}}}
}

// proxyEgressPolicy: proxy-labelled pods → DNS + the in-namespace egress proxy only.
func proxyEgressPolicy() *networkingv1.NetworkPolicy {
	tcp, udp := corev1.ProtocolTCP, corev1.ProtocolUDP
	p53, p3128 := intstr.FromInt32(53), intstr.FromInt32(3128)
	return &networkingv1.NetworkPolicy{ObjectMeta: metav1.ObjectMeta{Name: "msn-sandbox-egress-proxy", Namespace: k8sNS},
		Spec: networkingv1.NetworkPolicySpec{
			PodSelector: metav1.LabelSelector{MatchLabels: map[string]string{LabelManagedBy: ManagedByValue, LabelEgress: "proxy"}},
			PolicyTypes: []networkingv1.PolicyType{networkingv1.PolicyTypeEgress},
			Egress: []networkingv1.NetworkPolicyEgressRule{
				{To: []networkingv1.NetworkPolicyPeer{{NamespaceSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"kubernetes.io/metadata.name": "kube-system"}},
					PodSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"k8s-app": "kube-dns"}}}},
					Ports: []networkingv1.NetworkPolicyPort{{Protocol: &udp, Port: &p53}, {Protocol: &tcp, Port: &p53}}},
				{To: []networkingv1.NetworkPolicyPeer{{PodSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"app.kubernetes.io/name": "msn-egress-proxy"}}}},
					Ports: []networkingv1.NetworkPolicyPort{{Protocol: &tcp, Port: &p3128}}},
			}}}
}

func TestValidateEgressPolicies(t *testing.T) {
	if err := ValidateBaseEgressPolicy(baseEgressPolicy()); err != nil {
		t.Fatal(err)
	}
	if err := ValidateProxyEgressPolicy(proxyEgressPolicy()); err != nil {
		t.Fatal(err)
	}
	b := baseEgressPolicy()
	b.Spec.PolicyTypes = []networkingv1.PolicyType{networkingv1.PolicyTypeIngress}
	if ValidateBaseEgressPolicy(b) == nil {
		t.Fatal("base without Egress type accepted")
	}
	b = baseEgressPolicy()
	b.Spec.Egress = []networkingv1.NetworkPolicyEgressRule{{}}
	if ValidateBaseEgressPolicy(b) == nil {
		t.Fatal("base that allows egress accepted")
	}
	b = baseEgressPolicy()
	b.Spec.PodSelector.MatchLabels = map[string]string{"app": "other"}
	if ValidateBaseEgressPolicy(b) == nil {
		t.Fatal("base selecting other pods accepted")
	}
	cases := map[string]func(p *networkingv1.NetworkPolicy){
		"anywhere": func(p *networkingv1.NetworkPolicy) {
			p.Spec.Egress[1].To = []networkingv1.NetworkPolicyPeer{{IPBlock: &networkingv1.IPBlock{CIDR: "0.0.0.0/0"}}}
		},
		"all ports": func(p *networkingv1.NetworkPolicy) { p.Spec.Egress[1].Ports = nil },
		"all peers": func(p *networkingv1.NetworkPolicy) { p.Spec.Egress[1].To = nil },
		"every pod": func(p *networkingv1.NetworkPolicy) { p.Spec.Egress[1].To[0].PodSelector.MatchLabels = nil },
		"whole namespace": func(p *networkingv1.NetworkPolicy) {
			p.Spec.Egress[1].To[0] = networkingv1.NetworkPolicyPeer{NamespaceSelector: &metav1.LabelSelector{}}
		},
		"v6 anywhere": func(p *networkingv1.NetworkPolicy) {
			p.Spec.Egress[1].To = []networkingv1.NetworkPolicyPeer{{IPBlock: &networkingv1.IPBlock{CIDR: "::/0"}}}
		},
		"wrong selector": func(p *networkingv1.NetworkPolicy) { delete(p.Spec.PodSelector.MatchLabels, LabelEgress) },
		"no egress":      func(p *networkingv1.NetworkPolicy) { p.Spec.Egress = nil },
	}
	for name, mut := range cases {
		p := proxyEgressPolicy()
		mut(p)
		if ValidateProxyEgressPolicy(p) == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	// an external proxy by narrow CIDR is fine
	p := proxyEgressPolicy()
	p.Spec.Egress[1].To = []networkingv1.NetworkPolicyPeer{{IPBlock: &networkingv1.IPBlock{CIDR: "10.20.0.0/24"}}}
	if err := ValidateProxyEgressPolicy(p); err != nil {
		t.Fatal(err)
	}
}

func TestKubernetesProxyPodNeedsProxyPolicy(t *testing.T) {
	ctx := context.Background()
	s := spec()
	s.ProxyURL = "http://egress-proxy.msn-system:3128"
	// base policy present, proxy policy missing ⇒ refused
	cs := k8sCluster(t, "kata", nil)
	m, _ := newMgr(k8sDriver(t, cs, &fakeExec{}))
	if _, err := m.Create(ctx, s); !herr.Is(err, herr.PlatformBlocked) || !strings.Contains(err.Error(), "egress-proxy NetworkPolicy") {
		t.Fatalf("missing proxy policy: %v", err)
	}
	// widened proxy policy ⇒ refused
	wide := proxyEgressPolicy()
	wide.Spec.Egress[1].To = []networkingv1.NetworkPolicyPeer{{IPBlock: &networkingv1.IPBlock{CIDR: "0.0.0.0/0"}}}
	cs = k8sCluster(t, "kata", nil)
	if _, err := cs.NetworkingV1().NetworkPolicies(k8sNS).Create(ctx, wide, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	m, _ = newMgr(k8sDriver(t, cs, &fakeExec{}))
	if _, err := m.Create(ctx, s); !herr.Is(err, herr.PlatformBlocked) {
		t.Fatalf("widened proxy policy: %v", err)
	}
	// valid proxy policy ⇒ pod created with the egress CA mounted when configured
	cs = k8sCluster(t, "kata", nil)
	if _, err := cs.NetworkingV1().NetworkPolicies(k8sNS).Create(ctx, proxyEgressPolicy(), metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	m, _ = newMgr(k8sDriver(t, cs, &fakeExec{}, func(o *KubernetesOptions) { o.EgressCAConfigMap = "msn-egress-ca" }))
	box, err := m.Create(ctx, s)
	if err != nil {
		t.Fatal(err)
	}
	pod, err := cs.CoreV1().Pods(k8sNS).Get(ctx, box.DriverRef, metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	var caMounted, caEnv bool
	for _, vm := range pod.Spec.Containers[0].VolumeMounts {
		caMounted = caMounted || (vm.MountPath == EgressCAPath && vm.ReadOnly)
	}
	for _, e := range pod.Spec.Containers[0].Env {
		caEnv = caEnv || (e.Name == "SSL_CERT_FILE" && e.Value == EgressCAPath)
	}
	if !caMounted || !caEnv || pod.Labels[LabelEgress] != "proxy" {
		t.Fatalf("CA mount %v env %v labels %v", caMounted, caEnv, pod.Labels)
	}
}
