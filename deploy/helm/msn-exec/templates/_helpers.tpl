{{/*
-------------------------------------------------------------------------------------------------------------
Shared helpers for the msn-control and msn-exec charts.
This file is byte-identical in deploy/helm/msn-control/templates/_helpers.tpl and
deploy/helm/msn-exec/templates/_helpers.tpl (no library chart, so Argo CD needs no `helm dependency build`).
Edit both copies together. The chart-specific list of service keys lives in templates/_services.tpl.

Most helpers take a context dict:  (dict "root" $ "key" "<values key>" "svc" <service values>)
Service values shape (one top-level key per service, see values.yaml):
  <svcKey>:
    enabled, name, image: {repository, tag, digest}, replicas, ports: {<name>: <port>},
    probes: {type: http|grpc, port, liveness, readiness}, metrics: {port: <port name>, path},
    resources, hpa, pdb, serviceAccount: {roleArn, automountToken}, config: {ENV: value},
    secret: {existingSecret, optional, remoteKey}, writablePaths, network: {...}, rollout: {...}, ingress: {...}
-------------------------------------------------------------------------------------------------------------
*/}}

{{- define "msn.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Labels shared by every object of the release (root context). */}}
{{- define "msn.commonLabels" -}}
app.kubernetes.io/part-of: msn-aisdlc
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ include "msn.chart" . }}
msn.ai/env: {{ .Values.global.env | quote }}
msn.ai/plane: {{ .Values.global.plane | quote }}
{{- end -}}

{{- define "msn.selectorLabels" -}}
app.kubernetes.io/name: {{ .svc.name }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
{{- end -}}

{{- define "msn.labels" -}}
{{ include "msn.selectorLabels" . }}
app.kubernetes.io/component: {{ .key }}
app.kubernetes.io/version: {{ (.svc.image.tag | default .root.Chart.AppVersion) | toString | trunc 63 | quote }}
{{ include "msn.commonLabels" .root }}
{{- end -}}

{{/* Image reference. Digest wins over tag: <repository>@sha256:... else <repository>:<tag>.
     The release workflow bumps <svcKey>.image.tag and <svcKey>.image.digest in values.yaml. */}}
{{- define "msn.image" -}}
{{- $img := .svc.image -}}
{{- $repo := required (printf "%s.image.repository is required" .key) $img.repository -}}
{{- if $img.digest -}}
{{- printf "%s@%s" $repo $img.digest -}}
{{- else -}}
{{- printf "%s:%s" $repo (required (printf "%s.image.tag or %s.image.digest is required" .key .key) (toString (default "" $img.tag))) -}}
{{- end -}}
{{- end -}}

{{- define "msn.podSecurityContext" -}}
{{- $uid := .root.Values.global.runAsUser -}}
runAsNonRoot: true
runAsUser: {{ $uid }}
runAsGroup: {{ $uid }}
fsGroup: {{ $uid }}
fsGroupChangePolicy: OnRootMismatch
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{- define "msn.containerSecurityContext" -}}
{{- $uid := .root.Values.global.runAsUser -}}
runAsNonRoot: true
runAsUser: {{ $uid }}
runAsGroup: {{ $uid }}
readOnlyRootFilesystem: true
allowPrivilegeEscalation: false
privileged: false
capabilities:
  drop: ["ALL"]
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{/* ConfigMap data: global.config + MSN_ENV + <svc>.config. Values are rendered through `tpl`, so they may
     reference e.g. .Release.Namespace or .Values.sandbox.namespace in template braces. Never put secrets here. */}}
{{- define "msn.configData" -}}
{{- $root := .root -}}
{{- $data := dict -}}
{{- range $k, $v := $root.Values.global.config }}
{{- $_ := set $data $k (tpl (toString $v) $root) }}
{{- end }}
{{- $_ := set $data "MSN_ENV" (toString $root.Values.global.env) -}}
{{- range $k, $v := .svc.config }}
{{- $_ := set $data $k (tpl (toString $v) $root) }}
{{- end }}
{{- toYaml $data -}}
{{- end -}}

{{/* Downward-API and OpenTelemetry env (non-secret, per pod). */}}
{{- define "msn.env" -}}
- name: POD_NAME
  valueFrom:
    fieldRef:
      fieldPath: metadata.name
- name: POD_NAMESPACE
  valueFrom:
    fieldRef:
      fieldPath: metadata.namespace
{{- if .root.Values.global.otel.enabled }}
- name: OTEL_SERVICE_NAME
  value: {{ .svc.name | quote }}
- name: OTEL_EXPORTER_OTLP_ENDPOINT
  value: {{ .root.Values.global.otel.endpoint | quote }}
- name: OTEL_RESOURCE_ATTRIBUTES
  value: {{ printf "deployment.environment.name=%s,service.namespace=msn,k8s.pod.name=$(POD_NAME),k8s.namespace.name=$(POD_NAMESPACE)" .root.Values.global.env | quote }}
{{- end }}
{{- end -}}

{{- define "msn.containerPorts" -}}
{{- range $name, $port := .svc.ports }}
- name: {{ $name }}
  containerPort: {{ $port }}
  protocol: TCP
{{- end }}
{{- end -}}

{{/* Probes: HTTP /healthz (startup+liveness) and /readyz (readiness), or native gRPC health (grpc.health.v1). */}}
{{- define "msn.probes" -}}
{{- $p := .svc.probes -}}
{{- if eq $p.type "grpc" }}
startupProbe:
  grpc:
    port: {{ $p.port }}
  periodSeconds: 3
  failureThreshold: 40
livenessProbe:
  grpc:
    port: {{ $p.port }}
  periodSeconds: 10
  timeoutSeconds: 3
  failureThreshold: 3
readinessProbe:
  grpc:
    port: {{ $p.port }}
  periodSeconds: 5
  timeoutSeconds: 3
  failureThreshold: 2
{{- else }}
startupProbe:
  httpGet:
    path: {{ $p.liveness | default "/healthz" }}
    port: {{ $p.port }}
  periodSeconds: 3
  failureThreshold: 40
livenessProbe:
  httpGet:
    path: {{ $p.liveness | default "/healthz" }}
    port: {{ $p.port }}
  periodSeconds: 10
  timeoutSeconds: 3
  failureThreshold: 3
readinessProbe:
  httpGet:
    path: {{ $p.readiness | default "/readyz" }}
    port: {{ $p.port }}
  periodSeconds: 5
  timeoutSeconds: 3
  failureThreshold: 2
{{- end }}
{{- end -}}

{{/* /tmp is always an emptyDir (read-only root filesystem); writablePaths add more emptyDirs. */}}
{{- define "msn.volumes" -}}
- name: tmp
  emptyDir:
    sizeLimit: {{ .svc.tmpSizeLimit | default "256Mi" }}
{{- range $i, $p := .svc.writablePaths }}
- name: writable-{{ $i }}
  emptyDir:
    sizeLimit: 1Gi
{{- end }}
{{- if dig "workspace" "enabled" false .svc }}
- name: workspace
  persistentVolumeClaim:
    claimName: {{ .svc.workspace.claimName }}
{{- end }}
{{- with .svc.extraVolumes }}
{{ toYaml . }}
{{- end }}
{{- end -}}

{{- define "msn.volumeMounts" -}}
- name: tmp
  mountPath: /tmp
{{- range $i, $p := .svc.writablePaths }}
- name: writable-{{ $i }}
  mountPath: {{ $p }}
{{- end }}
{{- if dig "workspace" "enabled" false .svc }}
- name: workspace
  mountPath: {{ .svc.workspace.mountPath }}
{{- end }}
{{- with .svc.extraVolumeMounts }}
{{ toYaml . }}
{{- end }}
{{- end -}}

{{- define "msn.topologySpread" -}}
{{- if .root.Values.global.topologySpread }}
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: ScheduleAnyway
    labelSelector:
      matchLabels:
        {{- include "msn.selectorLabels" . | nindent 8 }}
  - maxSkew: 1
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: ScheduleAnyway
    labelSelector:
      matchLabels:
        {{- include "msn.selectorLabels" . | nindent 8 }}
{{- end }}
{{- end -}}

{{/* NetworkPolicy peers for a named group from networkPolicy.groups: {cidrs, except, namespace, podLabels, ports}.
     `except` is applied to every CIDR of the group (use it with 0.0.0.0/0 groups). */}}
{{- define "msn.groupPeers" -}}
{{- $g := . -}}
{{- range $g.cidrs }}
- ipBlock:
    cidr: {{ . }}
    {{- with $g.except }}
    except:
      {{- toYaml . | nindent 6 }}
    {{- end }}
{{- end }}
{{- if $g.namespace }}
- namespaceSelector:
    matchLabels:
      kubernetes.io/metadata.name: {{ $g.namespace }}
  {{- with $g.podLabels }}
  podSelector:
    matchLabels:
      {{- toYaml . | nindent 6 }}
  {{- end }}
{{- end }}
{{- end -}}

{{- define "msn.ports" -}}
{{- range . }}
- protocol: TCP
  port: {{ . }}
{{- end }}
{{- end -}}
