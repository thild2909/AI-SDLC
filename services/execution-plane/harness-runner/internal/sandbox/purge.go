package sandbox

import (
	"context"
	"strings"

	"github.com/docker/docker/api/types/container"
	"github.com/docker/docker/api/types/filters"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/herr"
)

// TaskPurger is implemented by drivers that can remove every sandbox of a task, including ones this runner no longer
// tracks (left by a crash or a restart). Used when a project is deleted (POST /v1/purge).
type TaskPurger interface {
	PurgeTask(ctx context.Context, tenantID, taskID string) (removed int, err error)
}

// PurgeTask removes every container labelled with this tenant + task (running or not).
func (d *DockerDriver) PurgeTask(ctx context.Context, tenantID, taskID string) (int, error) {
	f := filters.NewArgs(filters.Arg("label", "msn.tenant="+tenantID), filters.Arg("label", "msn.task="+taskID))
	list, err := d.cli.ContainerList(ctx, container.ListOptions{All: true, Filters: f})
	if err != nil {
		return 0, herr.Wrap(herr.UpstreamBroken, err, "container list")
	}
	n := 0
	for _, c := range list {
		if err := d.cli.ContainerRemove(ctx, c.ID, container.RemoveOptions{Force: true, RemoveVolumes: true}); err != nil && !strings.Contains(strings.ToLower(err.Error()), "no such container") {
			return n, herr.Wrap(herr.UpstreamBroken, err, "container remove")
		}
		n++
	}
	return n, nil
}

// PurgeTask deletes every sandbox pod of this tenant + task (tenant and task are annotations, not labels).
func (k *KubernetesDriver) PurgeTask(ctx context.Context, tenantID, taskID string) (int, error) {
	pods, err := k.cs.CoreV1().Pods(k.o.Namespace).List(ctx, metav1.ListOptions{LabelSelector: LabelManagedBy + "=" + ManagedByValue})
	if err != nil {
		return 0, herr.Wrap(herr.UpstreamBroken, err, "pod list")
	}
	n := 0
	for _, p := range pods.Items {
		if p.Annotations[AnnotationTenant] != tenantID || p.Annotations[AnnotationTask] != taskID {
			continue
		}
		if err := k.Destroy(ctx, p.Name); err != nil {
			return n, err
		}
		n++
	}
	return n, nil
}
