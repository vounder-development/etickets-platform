variable "commerce_table_name" {
  type = string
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

  global_secondary_index {
    name            = "hold-due"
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
  value = one(aws_dynamodb_table.commerce.global_secondary_index).name
}
