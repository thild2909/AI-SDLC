# Aurora PostgreSQL 16 — source of truth (ADR-003; docs/04 §4, §9). Ported from the v2 archive (aurora_postgres).
# - Storage + Performance Insights encrypted with a CMK; RDS-managed master secret (Secrets Manager, same CMK).
# - PITR: backup_retention_period = 35 days (docs/04 §9); deletion protection on in prod; TLS forced.
# - pgvector: Aurora PostgreSQL 16 ships the `vector` extension; it needs no shared_preload_libraries entry.
#   `CREATE EXTENSION IF NOT EXISTS vector` is executed by the schema migrations (db/postgres/migrations,
#   applied with tools/migrate.py) as the master user; the app role aeip_app is created by the migrations too.
# - Optional daily cross-region backup copy (AWS Backup) for DR.

data "aws_partition" "current" {}

locals {
  base_parameters = {
    "rds.force_ssl"                       = "1"
    "password_encryption"                 = "scram-sha-256"
    "shared_preload_libraries"            = "pg_stat_statements"
    "log_min_duration_statement"          = "500"
    "log_connections"                     = "1"
    "log_disconnections"                  = "1"
    "log_lock_waits"                      = "1"
    "log_statement"                       = "ddl"
    "idle_in_transaction_session_timeout" = "60000"
    "track_io_timing"                     = "1"
  }
  cluster_parameters = merge(local.base_parameters, var.extra_cluster_parameters)
  static_parameters  = ["shared_preload_libraries"]
}

resource "aws_db_subnet_group" "this" {
  name       = var.name
  subnet_ids = var.subnet_ids
  tags       = var.tags
}

resource "aws_security_group" "this" {
  name        = "${var.name}-aurora"
  description = "Aurora PostgreSQL ${var.name}"
  vpc_id      = var.vpc_id
  tags        = merge(var.tags, { Name = "${var.name}-aurora" })
}

resource "aws_vpc_security_group_ingress_rule" "sg" {
  for_each                     = toset(var.allowed_security_group_ids)
  security_group_id            = aws_security_group.this.id
  description                  = "PostgreSQL from ${each.value}"
  referenced_security_group_id = each.value
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
}

resource "aws_vpc_security_group_ingress_rule" "cidr" {
  for_each          = toset(var.allowed_cidrs)
  security_group_id = aws_security_group.this.id
  description       = "PostgreSQL from ${each.value}"
  cidr_ipv4         = each.value
  ip_protocol       = "tcp"
  from_port         = 5432
  to_port           = 5432
}

resource "aws_rds_cluster_parameter_group" "this" {
  name        = "${var.name}-cluster-pg16"
  family      = "aurora-postgresql16"
  description = "MSN cluster parameters (${var.name})"

  dynamic "parameter" {
    for_each = local.cluster_parameters
    content {
      name         = parameter.key
      value        = parameter.value
      apply_method = contains(local.static_parameters, parameter.key) ? "pending-reboot" : "immediate"
    }
  }

  tags = var.tags

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_db_parameter_group" "this" {
  name        = "${var.name}-instance-pg16"
  family      = "aurora-postgresql16"
  description = "MSN instance parameters (${var.name})"
  tags        = var.tags

  lifecycle {
    create_before_destroy = true
  }
}

data "aws_iam_policy_document" "monitoring_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["monitoring.rds.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "monitoring" {
  name               = "${var.name}-rds-monitoring"
  assume_role_policy = data.aws_iam_policy_document.monitoring_assume.json
  tags               = var.tags
}

resource "aws_iam_role_policy_attachment" "monitoring" {
  role       = aws_iam_role.monitoring.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AmazonRDSEnhancedMonitoringRole"
}

resource "aws_rds_cluster" "this" {
  cluster_identifier                  = var.name
  engine                              = "aurora-postgresql"
  engine_mode                         = "provisioned"
  engine_version                      = var.engine_version
  database_name                       = var.database_name
  master_username                     = var.master_username
  manage_master_user_password         = true
  master_user_secret_kms_key_id       = var.kms_key_arn
  db_subnet_group_name                = aws_db_subnet_group.this.name
  vpc_security_group_ids              = [aws_security_group.this.id]
  db_cluster_parameter_group_name     = aws_rds_cluster_parameter_group.this.name
  storage_encrypted                   = true
  kms_key_id                          = var.kms_key_arn
  iam_database_authentication_enabled = true
  backup_retention_period             = var.backup_retention_days
  preferred_backup_window             = var.preferred_backup_window
  preferred_maintenance_window        = var.preferred_maintenance_window
  copy_tags_to_snapshot               = true
  deletion_protection                 = var.deletion_protection
  skip_final_snapshot                 = var.skip_final_snapshot
  final_snapshot_identifier           = var.skip_final_snapshot ? null : "${var.name}-final"
  enabled_cloudwatch_logs_exports     = ["postgresql"]
  allow_major_version_upgrade         = false
  apply_immediately                   = false

  dynamic "serverlessv2_scaling_configuration" {
    for_each = var.serverless_v2_scaling == null ? [] : [var.serverless_v2_scaling]
    content {
      min_capacity = serverlessv2_scaling_configuration.value.min_capacity
      max_capacity = serverlessv2_scaling_configuration.value.max_capacity
    }
  }

  tags = var.tags

  lifecycle {
    ignore_changes = [engine_version] # minor upgrades applied by AWS (auto_minor_version_upgrade)
  }
}

resource "aws_rds_cluster_instance" "this" {
  count                                 = var.instance_count
  identifier                            = "${var.name}-${count.index}"
  cluster_identifier                    = aws_rds_cluster.this.id
  engine                                = aws_rds_cluster.this.engine
  engine_version                        = aws_rds_cluster.this.engine_version
  instance_class                        = var.instance_class
  db_subnet_group_name                  = aws_db_subnet_group.this.name
  db_parameter_group_name               = aws_db_parameter_group.this.name
  publicly_accessible                   = false
  auto_minor_version_upgrade            = true
  performance_insights_enabled          = true
  performance_insights_kms_key_id       = var.kms_key_arn
  performance_insights_retention_period = 7
  monitoring_interval                   = 30
  monitoring_role_arn                   = aws_iam_role.monitoring.arn
  promotion_tier                        = count.index
  copy_tags_to_snapshot                 = true
  tags                                  = var.tags
}

# ---------------------------------------------------------------- optional cross-region backup copy (DR)
resource "aws_backup_vault" "this" {
  count       = var.dr_backup == null ? 0 : 1
  name        = "${var.name}-vault"
  kms_key_arn = var.kms_key_arn
  tags        = var.tags
}

resource "aws_backup_plan" "this" {
  count = var.dr_backup == null ? 0 : 1
  name  = "${var.name}-daily"

  rule {
    rule_name         = "daily-cross-region"
    target_vault_name = aws_backup_vault.this[0].name
    schedule          = "cron(0 18 * * ? *)"
    start_window      = 60
    completion_window = 360

    lifecycle {
      delete_after = 35
    }

    copy_action {
      destination_vault_arn = var.dr_backup.destination_vault_arn
      lifecycle {
        delete_after = var.dr_backup.retention_days
      }
    }
  }

  tags = var.tags
}

data "aws_iam_policy_document" "backup_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["backup.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "backup" {
  count              = var.dr_backup == null ? 0 : 1
  name               = "${var.name}-backup"
  assume_role_policy = data.aws_iam_policy_document.backup_assume.json
  tags               = var.tags
}

resource "aws_iam_role_policy_attachment" "backup" {
  count      = var.dr_backup == null ? 0 : 1
  role       = aws_iam_role.backup[0].name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForBackup"
}

resource "aws_backup_selection" "this" {
  count        = var.dr_backup == null ? 0 : 1
  name         = "${var.name}-aurora"
  plan_id      = aws_backup_plan.this[0].id
  iam_role_arn = aws_iam_role.backup[0].arn
  resources    = [aws_rds_cluster.this.arn]
}
