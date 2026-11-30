variable "commerce_table_name" {
  type = string
}

variable "waiting_index_enabled" {
  type    = bool
  default = false
}

locals {
  hold_due_index_name = "hold-due"
  waiting_index_name  = "waiting"
}

resource "aws_dynamodb_table" "commerce" {
  name                        = var.commerce_table_name
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "pk"
  range_key                   = "sk"
  deletion_protection_enabled = true

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  attribute {
    name = "holdShard"
    type = "S"
  }

  attribute {
    name = "holdDueAt"
    type = "N"
  }

  dynamic "attribute" {
    for_each = var.waiting_index_enabled ? toset(["waitingShard", "waitingSort"]) : toset([])
    content {
      name = attribute.value
      type = "S"
    }
  }

  global_secondary_index {
    name            = local.hold_due_index_name
    projection_type = "KEYS_ONLY"

    key_schema {
      attribute_name = "holdShard"
      key_type       = "HASH"
    }

    key_schema {
      attribute_name = "holdDueAt"
      key_type       = "RANGE"
    }
  }

  dynamic "global_secondary_index" {
    for_each = var.waiting_index_enabled ? [local.waiting_index_name] : []
    content {
      name            = global_secondary_index.value
      projection_type = "KEYS_ONLY"

      key_schema {
        attribute_name = "waitingShard"
        key_type       = "HASH"
      }

      key_schema {
        attribute_name = "waitingSort"
        key_type       = "RANGE"
      }
    }
  }

  dynamic "ttl" {
    for_each = var.waiting_index_enabled ? [true] : []
    content {
      attribute_name = "ttlAt"
      enabled        = true
    }
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  lifecycle {
    prevent_destroy = true
  }
}

output "commerce_table_name" {
  value = aws_dynamodb_table.commerce.name
}

output "commerce_table_arn" {
  value = aws_dynamodb_table.commerce.arn
}

output "hold_due_index_name" {
  value      = local.hold_due_index_name
  depends_on = [aws_dynamodb_table.commerce]
}

output "waiting_index_name" {
  value      = var.waiting_index_enabled ? local.waiting_index_name : null
  depends_on = [aws_dynamodb_table.commerce]
}
