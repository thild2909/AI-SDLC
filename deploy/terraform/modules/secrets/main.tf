# Secrets Manager entries for the services (<prefix>/<name>), created WITHOUT values. Each holds a JSON object whose
# keys are env var names (deploy/README.md lists them); External Secrets (Helm externalSecrets.enabled) syncs the
# object into the Kubernetes Secret <svc>.secret.existingSecret. Fill values out of band:
#   aws secretsmanager put-secret-value --secret-id msn/<env>/<name> --secret-string file://<name>.json

resource "aws_secretsmanager_secret" "this" {
  for_each                = var.secrets
  name                    = "${var.prefix}/${each.key}"
  description             = "${each.value} (keys documented in deploy/README.md)"
  kms_key_id              = var.kms_key_arn
  recovery_window_in_days = var.recovery_window_in_days
  tags                    = merge(var.tags, { "msn.ai/secret" = each.key })
}
