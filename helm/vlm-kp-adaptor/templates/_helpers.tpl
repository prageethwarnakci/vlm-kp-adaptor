{{- define "vlm-kp-adaptor.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
The release name alone when it already contains the chart name (the usual release vlm-kp-adaptor
gives vlm-kp-adaptor, not vlm-kp-adaptor-vlm-kp-adaptor), otherwise release-chart.
*/}}
{{- define "vlm-kp-adaptor.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := include "vlm-kp-adaptor.name" . -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "vlm-kp-adaptor.labels" -}}
app.kubernetes.io/name: {{ include "vlm-kp-adaptor.name" . }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "vlm-kp-adaptor.selectorLabels" -}}
app.kubernetes.io/name: {{ include "vlm-kp-adaptor.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "vlm-kp-adaptor.serviceAccountName" -}}
{{- default (include "vlm-kp-adaptor.fullname" .) .Values.serviceAccount.name -}}
{{- end -}}

{{/*
The image tag. There is no usable default: every deployed release carries its own immutable tag, so
a rollback changes what runs. The render fails while the tag is empty or still the placeholder.
*/}}
{{- define "vlm-kp-adaptor.imageTag" -}}
{{- $tag := trim (toString (.Values.image.tag | default "")) -}}
{{- if or (eq $tag "") (eq $tag "unset-see-deploy-script") -}}
{{- fail "image.tag must be set to the image's own immutable tag (scripts/deploy-local.sh passes the git short SHA with --set-string); the chart has no usable default" -}}
{{- end -}}
{{- $tag -}}
{{- end -}}

{{- define "vlm-kp-adaptor.secretName" -}}
{{- required "secrets.name must name the Secret that holds EPISTEME_API_KEY" .Values.secrets.name -}}
{{- end -}}

{{/*
The Episteme base URL. The adaptor sends the Episteme API key on every call, so the base must be
https (in any letter case of the scheme); the render fails while it is empty or uses another scheme.
The adaptor's own start-up check refuses the same values.
*/}}
{{- define "vlm-kp-adaptor.epistemeBase" -}}
{{- $base := trim (toString (.Values.episteme.base | default "")) -}}
{{- if not (hasPrefix "https://" (lower $base)) -}}
{{- fail "episteme.base must be the Episteme knowledge API base URL and must use https:// (the adaptor sends the API key on every call)" -}}
{{- end -}}
{{- $base -}}
{{- end -}}
