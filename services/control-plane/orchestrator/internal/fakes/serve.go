package fakes

import (
	"context"
	"net"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/activities"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/test/bufconn"
)

// Register registers every fake service on a gRPC server (one server plays both AI and platform).
func Register(g *grpc.Server, w *World) {
	aiv1.RegisterIntelligenceServiceServer(g, Intelligence{W: w})
	aiv1.RegisterAgentGraphServiceServer(g, Graph{W: w})
	aiv1.RegisterMemoryServiceServer(g, Memory{W: w})
	platformv1.RegisterWorkServiceServer(g, Work{W: w})
	platformv1.RegisterEvidenceServiceServer(g, Evidence{W: w})
	platformv1.RegisterInboxServiceServer(g, Inbox{W: w})
	platformv1.RegisterEventServiceServer(g, Events{W: w})
	platformv1.RegisterReleaseServiceServer(g, Release{R: w.Rel})
	platformv1.RegisterProjectRunServiceServer(g, Projects{P: w.Prj})
}

// StartBufconn serves the fakes in memory and returns connected clients plus a stop func.
func StartBufconn(w *World) (activities.Clients, func()) {
	lis := bufconn.Listen(1 << 20)
	g := grpc.NewServer()
	Register(g, w)
	go func() { _ = g.Serve(lis) }()
	conn, err := grpc.NewClient("passthrough:///bufnet",
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) { return lis.DialContext(ctx) }),
		grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		panic(err)
	}
	return activities.NewGRPCClients(conn, conn), func() { _ = conn.Close(); g.Stop() }
}

// StartTCP serves the AI fakes and the platform fakes on two ephemeral TCP ports (integration tests).
func StartTCP(w *World) (aiAddr, platformAddr string, stop func(), err error) {
	aiLis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", "", nil, err
	}
	plLis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		_ = aiLis.Close()
		return "", "", nil, err
	}
	ai, pl := grpc.NewServer(), grpc.NewServer()
	aiv1.RegisterIntelligenceServiceServer(ai, Intelligence{W: w})
	aiv1.RegisterAgentGraphServiceServer(ai, Graph{W: w})
	aiv1.RegisterMemoryServiceServer(ai, Memory{W: w})
	platformv1.RegisterWorkServiceServer(pl, Work{W: w})
	platformv1.RegisterEvidenceServiceServer(pl, Evidence{W: w})
	platformv1.RegisterInboxServiceServer(pl, Inbox{W: w})
	platformv1.RegisterEventServiceServer(pl, Events{W: w})
	platformv1.RegisterReleaseServiceServer(pl, Release{R: w.Rel})
	platformv1.RegisterProjectRunServiceServer(pl, Projects{P: w.Prj})
	go func() { _ = ai.Serve(aiLis) }()
	go func() { _ = pl.Serve(plLis) }()
	return aiLis.Addr().String(), plLis.Addr().String(), func() { ai.Stop(); pl.Stop() }, nil
}
