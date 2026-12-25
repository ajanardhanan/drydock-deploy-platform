# DryDock — Tier 2 Prefixed On-Demand DynamoDB Table Module
# Provisions in ~10 seconds with PAY_PER_REQUEST billing (pennies) & TTL auto-cleanup.

terraform {
  required_version = ">= 1.6.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.0"
    }
  }
}

variable "base_table_name" {
  type = string
}

variable "sandbox_id" {
  type = string
}

variable "hash_key" {
  type = string
}

variable "owner" {
  type = string
}

variable "ttl_expires_at" {
  type = string
}

locals {
  table_name = "${replace(var.sandbox_id, "-", "_")}_${var.base_table_name}"
}

resource "aws_dynamodb_table" "ephemeral" {
  name         = local.table_name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = var.hash_key

  attribute {
    name = var.hash_key
    type = "S"
  }

  ttl {
    attribute_name = "expiresAtEpoch"
    enabled        = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = {
    "drydock:managed"     = "true"
    "drydock:sandbox-id"  = var.sandbox_id
    "drydock:owner"       = var.owner
    "drydock:ttl-expires" = var.ttl_expires_at
  }
}

output "ephemeral_table_name" {
  value = aws_dynamodb_table.ephemeral.name
}
