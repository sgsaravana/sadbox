{{- define "sadbox.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "sadbox.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "sadbox.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: {{ include "sadbox.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "sadbox.selectorLabels" -}}
app.kubernetes.io/name: {{ include "sadbox.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "sadbox.dataClaimName" -}}
{{- if .Values.persistence.existingClaim -}}
{{- .Values.persistence.existingClaim -}}
{{- else -}}
{{- printf "%s-data" (include "sadbox.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "sadbox.secretName" -}}
{{- if .Values.auth.existingSecret -}}
{{- .Values.auth.existingSecret -}}
{{- else -}}
{{- printf "%s-auth" (include "sadbox.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "sadbox.metricsSecretName" -}}
{{- if .Values.metrics.existingSecret -}}
{{- .Values.metrics.existingSecret -}}
{{- else -}}
{{- printf "%s-metrics" (include "sadbox.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "sadbox.cryptoSecretName" -}}
{{- if .Values.crypto.existingSecret -}}
{{- .Values.crypto.existingSecret -}}
{{- else -}}
{{- printf "%s-master-key" (include "sadbox.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "sadbox.routeDomain" -}}
{{- .Values.routes.domain | default .Values.host -}}
{{- end -}}

{{- define "sadbox.validate" -}}
{{- if not .Values.host -}}
{{- fail "host is required (the public hostname of the UI/API)" -}}
{{- end -}}
{{- if not .Values.image.tag -}}
{{- fail "image.tag is required (the release tag, e.g. v0.9.0-beta.1)" -}}
{{- end -}}
{{- if and (not .Values.auth.existingSecret) (not .Values.auth.password) -}}
{{- fail "set auth.existingSecret or auth.password" -}}
{{- end -}}
{{- if and (not .Values.auth.existingSecret) (lt (len .Values.auth.password) 8) -}}
{{- fail "auth.password must be at least 8 characters" -}}
{{- end -}}
{{- if and (not .Values.persistence.create) (not .Values.persistence.existingClaim) -}}
{{- fail "persistence.create=false needs persistence.existingClaim" -}}
{{- end -}}
{{- if and .Values.baseDisk.pullJob.enabled (not .Values.baseDisk.pullJob.artifact) -}}
{{- fail "baseDisk.pullJob.enabled needs baseDisk.pullJob.artifact" -}}
{{- end -}}
{{- if and .Values.baseDisk.pullJob.enabled (gt (int .Values.replicaCount) 0) -}}
{{- fail "baseDisk.pullJob.enabled needs replicaCount=0: the data volume is ReadWriteOnce and the Job must hold it alone. Install with replicaCount=0, wait for the Job, then upgrade to 1 (README)." -}}
{{- end -}}
{{- if not (has .Values.kvm.mode (list "device-plugin" "privileged")) -}}
{{- fail "kvm.mode must be device-plugin or privileged" -}}
{{- end -}}
{{- if and .Values.metrics.enabled (not .Values.metrics.existingSecret) (not .Values.metrics.token) -}}
{{- fail "metrics.enabled needs metrics.existingSecret or metrics.token" -}}
{{- end -}}
{{- if and .Values.metrics.serviceMonitor.enabled (not .Values.metrics.enabled) -}}
{{- fail "metrics.serviceMonitor.enabled needs metrics.enabled" -}}
{{- end -}}
{{- if and .Values.crypto.existingSecret .Values.crypto.value -}}
{{- fail "set crypto.existingSecret or crypto.value, not both" -}}
{{- end -}}
{{- end -}}
