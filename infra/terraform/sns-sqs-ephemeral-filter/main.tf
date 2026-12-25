# DryDock — AWS Native SNS -> SQS Ephemeral Worker Isolation Module
# Solves the competing-consumer / queue-draining problem with ZERO baseline code changes.

terraform {
  required_version = ">= 1.6.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.0"
    }
  }
}

variable "topic_arn" {
  description = "ARN of the existing stable baseline SNS Topic"
  type        = string
}

variable "worker_service_name" {
  description = "Logical name of the worker service (e.g., ledger-posting-worker)"
  type        = string
}

variable "sandbox_id" {
  description = "Ephemeral sandbox identifier (e.g., pr-42). Leave null for baseline queue."
  type        = string
  default     = null
}

variable "owner" {
  description = "Accountable engineer/team for banking cost attribution"
  type        = string
}

variable "ttl_expires_at" {
  description = "ISO-8601 expiration timestamp for automated reaper cleanup"
  type        = string
}

locals {
  is_ephemeral = var.sandbox_id != null && var.sandbox_id != ""
  queue_name   = local.is_ephemeral ? "${var.worker_service_name}-${var.sandbox_id}-queue" : "${var.worker_service_name}-baseline-queue"
  dlq_name     = "${local.queue_name}-dlq"

  filter_policy = local.is_ephemeral ? jsonencode({
    sandbox_id = [var.sandbox_id]
  }) : jsonencode({
    sandbox_id = [{ exists = false }]
  })

  common_tags = {
    "drydock:managed"     = "true"
    "drydock:sandbox-id"  = local.is_ephemeral ? var.sandbox_id : "baseline"
    "drydock:owner"       = var.owner
    "drydock:ttl-expires" = var.ttl_expires_at
    "drydock:service"     = var.worker_service_name
  }
}

resource "aws_sqs_queue" "dlq" {
  name                      = local.dlq_name
  message_retention_seconds = 172800 # 2 days for ephemeral debugging
  sqs_managed_sse_enabled   = true
  tags                      = local.common_tags
}

resource "aws_sqs_queue" "worker_queue" {
  name                       = local.queue_name
  visibility_timeout_seconds = 60
  message_retention_seconds  = 86400
  sqs_managed_sse_enabled    = true
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dlq.arn
    maxReceiveCount     = 3
  })
  tags = local.common_tags
}

resource "aws_sqs_queue_policy" "allow_sns" {
  queue_url = aws_sqs_queue.worker_queue.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AllowBaselineSnsTopicPublish"
        Effect    = "Allow"
        Principal = { Service = "sns.amazonaws.com" }
        Action    = "sqs:SendMessage"
        Resource  = aws_sqs_queue.worker_queue.arn
        Condition = {
          ArnEquals = { "aws:SourceArn" = var.topic_arn }
        }
      }
    ]
  })
}

resource "aws_sns_topic_subscription" "filtered_worker_sub" {
  topic_arn            = var.topic_arn
  protocol             = "sqs"
  endpoint             = aws_sqs_queue.worker_queue.arn
  raw_message_delivery = false
  filter_policy        = local.filter_policy
  filter_policy_scope  = "MessageAttributes"
}

output "queue_url" {
  value = aws_sqs_queue.worker_queue.url
}

output "queue_arn" {
  value = aws_sqs_queue.worker_queue.arn
}

output "applied_filter_policy" {
  value = local.filter_policy
}
