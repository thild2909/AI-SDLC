// Command egress-proxy is the per-sandbox egress + credential proxy (internal/egressproxy): the only way out of a
// proxy-mode sandbox. It listens for sandbox traffic on MSN_EGRESS_LISTEN (:3128) and for the harness admin API on
// MSN_EGRESS_ADMIN_LISTEN (:3129, never reachable from sandboxes). Every decision is made by the Rust guard
// (MSN_GUARD_GRPC_ADDR); the guard being unreachable denies everything.
//
// Environment:
//
//	MSN_EGRESS_LISTEN            :3128   sandbox-facing forward proxy
//	MSN_EGRESS_ADMIN_LISTEN      :3129   admin API (PUT/DELETE /v1/sandboxes/{id}, GET /v1/ca.pem, /healthz, /metrics)
//	MSN_EGRESS_ADMIN_TOKEN               bearer token for /v1/sandboxes (required unless MSN_EGRESS_ADMIN_INSECURE=true)
//	MSN_GUARD_GRPC_ADDR          localhost:50091
//	MSN_EGRESS_CA_CERT/_CA_KEY           interception CA (PEM files); or MSN_EGRESS_CA_DIR (load or generate ca.pem/ca-key.pem)
//	MSN_EGRESS_OPAQUE_TUNNELS    false   without a CA: allow CONNECT tunnels for whole-host rules only
//	MSN_EGRESS_INFRA_HOSTS               comma list of host:port harness endpoints (model relay, hook endpoint)
//	MSN_EGRESS_SECRETS_DIR               mounted secrets (<dir>/<tenant>/<ref> or <dir>/<ref>)
//	MSN_EGRESS_SECRET_<REF> / MSN_EGRESS_SECRET_<TENANT>__<REF>   env-backed secrets (dev)
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	guardv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/guard/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/egressproxy"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
)

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func envBool(k string) bool {
	switch strings.ToLower(os.Getenv(k)) {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo})).With("service", "egress-proxy")
	if err := run(log); err != nil {
		log.Error("fatal", "err", err)
		os.Exit(1)
	}
}

func loadCA() (*egressproxy.CA, error) {
	cert, key, dir := os.Getenv("MSN_EGRESS_CA_CERT"), os.Getenv("MSN_EGRESS_CA_KEY"), os.Getenv("MSN_EGRESS_CA_DIR")
	switch {
	case cert != "" || key != "":
		c, err := os.ReadFile(cert)
		if err != nil {
			return nil, fmt.Errorf("MSN_EGRESS_CA_CERT: %w", err)
		}
		k, err := os.ReadFile(key)
		if err != nil {
			return nil, fmt.Errorf("MSN_EGRESS_CA_KEY: %w", err)
		}
		return egressproxy.LoadCA(c, k)
	case dir != "":
		return egressproxy.LoadOrGenerateCA(dir)
	}
	return nil, nil
}

func run(log *slog.Logger) error {
	adminToken := os.Getenv("MSN_EGRESS_ADMIN_TOKEN")
	if adminToken == "" && !envBool("MSN_EGRESS_ADMIN_INSECURE") {
		return errors.New("MSN_EGRESS_ADMIN_TOKEN is required (MSN_EGRESS_ADMIN_INSECURE=true for an isolated dev admin port)")
	}
	ca, err := loadCA()
	if err != nil {
		return err
	}
	opaque := envBool("MSN_EGRESS_OPAQUE_TUNNELS")
	if ca == nil {
		if opaque {
			log.Warn("no interception CA: HTTPS is tunnelled opaquely for whole-host rules only (method/path/credentials not enforced inside TLS)")
		} else {
			log.Warn("no interception CA: HTTPS (CONNECT) is denied; set MSN_EGRESS_CA_DIR or MSN_EGRESS_CA_CERT/KEY")
		}
	}
	guardAddr := env("MSN_GUARD_GRPC_ADDR", "localhost:50091")
	conn, err := grpc.NewClient(guardAddr, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		return fmt.Errorf("guard %s: %w", guardAddr, err)
	}
	defer conn.Close()
	g := egressproxy.GuardClient{C: guardv1.NewGuardServiceClient(conn)}
	var secrets egressproxy.ChainSecrets
	secrets = append(secrets, egressproxy.EnvSecrets{})
	if d := os.Getenv("MSN_EGRESS_SECRETS_DIR"); d != "" {
		secrets = append(secrets, egressproxy.DirSecrets{Dir: d})
	}
	var infra []string
	for _, h := range strings.Split(os.Getenv("MSN_EGRESS_INFRA_HOSTS"), ",") {
		if h = strings.TrimSpace(h); h != "" {
			infra = append(infra, h)
		}
	}
	reg := egressproxy.NewRegistry(nil)
	metrics := egressproxy.NewMetrics()
	p, err := egressproxy.New(egressproxy.Options{Registry: reg, Checker: g, Subst: g, Secrets: secrets, CA: ca, OpaqueTunnels: opaque,
		InfraHosts: infra, Log: log, Metrics: metrics})
	if err != nil {
		return err
	}
	defer p.Close()
	ps := &http.Server{Addr: env("MSN_EGRESS_LISTEN", ":3128"), Handler: p, ReadHeaderTimeout: 30 * time.Second}
	as := &http.Server{Addr: env("MSN_EGRESS_ADMIN_LISTEN", ":3129"), Handler: egressproxy.AdminHandler(reg, ca, metrics, adminToken), ReadHeaderTimeout: 10 * time.Second}
	errc := make(chan error, 2)
	go func() { errc <- ps.ListenAndServe() }()
	go func() { errc <- as.ListenAndServe() }()
	log.Info("egress proxy listening", "proxy", ps.Addr, "admin", as.Addr, "guard", guardAddr, "interception", ca != nil, "infra_hosts", infra)
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM, os.Interrupt)
	select {
	case s := <-sig:
		log.Info("shutdown", "signal", s.String())
	case err := <-errc:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			return err
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = ps.Shutdown(ctx)
	_ = as.Shutdown(ctx)
	return nil
}
