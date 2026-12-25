# DryDock — Tier 2 AWS Aurora Fast Clone Module (MySQL & PostgreSQL)
# Uses copy-on-write storage cloning from the stable baseline Aurora cluster.
# Enforces hard banking cost & security guardrails via Terraform validation blocks.

terraform {
  required_version = ">= 1.6.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.0"
    }
  }
}

variable "source_cluster_identifier" {
  description = "Baseline Aurora cluster identifier to copy-on-write clone from"
  type        = string
}

variable "sandbox_id" {
  description = "Ephemeral sandbox ID (e.g., pr-42)"
  type        = string
  validation {
    condition     = can(regex("^[a-z0-9-]{2,32}$", var.sandbox_id))
    error_message = "sandbox_id must be 2-32 lowercase alphanumeric/hyphen characters."
  }
}

variable "engine" {
  description = "Aurora engine: aurora-postgresql or aurora-mysql"
  type        = string
  default     = "aurora-postgresql"
  validation {
    condition     = contains(["aurora-postgresql", "aurora-mysql"], var.engine)
    error_message = "Engine must be aurora-postgresql or aurora-mysql."
  }
}

variable "instance_class" {
  description = "Capped ephemeral DB instance class (banking guardrail)"
  type        = string
  default     = "db.serverless"
  validation {
    condition     = contains(["db.serverless", "db.t4g.medium", "db.r6g.large"], var.instance_class)
    error_message = "GUARDRAIL VIOLATION: Oversized DB instance class blocked in ephemeral sandbox."
  }
}

variable "db_subnet_group_name" {
  type = string
}

variable "vpc_security_group_ids" {
  type = list(string)
}

variable "owner" {
  type = string
}

variable "ttl_expires_at" {
  type = string
}

resource "aws_rds_cluster" "ephemeral_clone" {
  cluster_identifier     = "${var.source_cluster_identifier}-${var.sandbox_id}"
  engine                 = var.engine
  db_subnet_group_name   = var.db_subnet_group_name
  vpc_security_group_ids = var.vpc_security_group_ids
  storage_encrypted      = true
  skip_final_snapshot    = true
  deletion_protection    = false

  restore_to_point_in_time {
    source_cluster_identifier  = var.source_cluster_identifier
    restore_type               = "copy-on-write"
    use_latest_restorable_time = true
  }

  serverlessv2_scaling_configuration {
    min_capacity = 0.5
    max_capacity = 2.0 # Hard banking cost cap for ephemeral sandboxes
  }

  tags = {
    "drydock:managed"     = "true"
    "drydock:sandbox-id"  = var.sandbox_id
    "drydock:owner"       = var.owner
    "drydock:ttl-expires" = var.ttl_expires_at
  }
}

resource "aws_rds_cluster_instance" "ephemeral_writer" {
  identifier          = "${var.source_cluster_identifier}-${var.sandbox_id}-writer"
  cluster_identifier  = aws_rds_cluster.ephemeral_clone.id
  instance_class      = var.instance_class
  engine              = aws_rds_cluster.ephemeral_clone.engine
  engine_version      = aws_rds_cluster.ephemeral_clone.engine_version
  publicly_accessible = false # Zero-trust banking guardrail
}

output "clone_writer_endpoint" {
  value = aws_rds_cluster.ephemeral_clone.endpoint
}
