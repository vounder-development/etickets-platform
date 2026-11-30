variable "aws_account_id" {
  type = string
}

variable "hold_expiry_name" {
  type = string
}

variable "hold_expiry_package_path" {
  type = string
}

variable "hold_due_index_name" {
  type = string
}

locals {
  hold_expiry_partition_keys = ["HOLD#*", "INVENTORY#*"]
}

resource "aws_cloudwatch_log_group" "hold_expiry" {
  name              = "/aws/lambda/${var.hold_expiry_name}"
  retention_in_days = 30
}

resource "aws_iam_role" "hold_expiry" {
  name = var.hold_expiry_name
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "hold_expiry" {
  name = "ReleaseExpiredHolds"
  role = aws_iam_role.hold_expiry.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "dynamodb:Query"
      Resource = "${var.commerce_table_arn}/index/${var.hold_due_index_name}"
      Condition = {
        "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = [for shard in range(8) : "HOLD#${shard}"] }
        Null                        = { "dynamodb:LeadingKeys" = "false" }
      }
      }, {
      Effect   = "Allow"
      Action   = "dynamodb:GetItem"
      Resource = var.commerce_table_arn
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = local.hold_expiry_partition_keys }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
      }, {
      Effect   = "Allow"
      Action   = "dynamodb:UpdateItem"
      Resource = var.commerce_table_arn
      Condition = {
        "ForAllValues:StringLike"  = { "dynamodb:LeadingKeys" = local.hold_expiry_partition_keys }
        "ForAnyValue:StringEquals" = { "dynamodb:EnclosingOperation" = ["TransactWriteItems"] }
        Null                       = { "dynamodb:LeadingKeys" = "false" }
      }
      }, {
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.hold_expiry.arn}:*"
    }]
  })
}

resource "aws_lambda_function" "hold_expiry" {
  function_name                  = var.hold_expiry_name
  filename                       = var.hold_expiry_package_path
  code_sha256                    = filebase64sha256(var.hold_expiry_package_path)
  handler                        = "index.handler"
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  role                           = aws_iam_role.hold_expiry.arn
  memory_size                    = 256
  timeout                        = 30
  reserved_concurrent_executions = 1
  publish                        = true

  environment {
    variables = {
      EPS_PROFILE    = "aws-prod"
      COMMERCE_TABLE = var.commerce_table_name
      HOLD_DUE_INDEX = var.hold_due_index_name
    }
  }

  logging_config {
    log_format = "JSON"
    log_group  = aws_cloudwatch_log_group.hold_expiry.name
  }

  depends_on = [aws_iam_role_policy.hold_expiry]
}

resource "aws_lambda_alias" "hold_expiry" {
  name             = "live"
  function_name    = aws_lambda_function.hold_expiry.function_name
  function_version = aws_lambda_function.hold_expiry.version
}

resource "aws_lambda_function_event_invoke_config" "hold_expiry" {
  function_name                = aws_lambda_function.hold_expiry.function_name
  qualifier                    = aws_lambda_alias.hold_expiry.name
  maximum_event_age_in_seconds = 60
  maximum_retry_attempts       = 0
}

resource "aws_scheduler_schedule_group" "hold_expiry" {
  name = var.hold_expiry_name
}

resource "aws_iam_role" "hold_expiry_scheduler" {
  name = "${var.hold_expiry_name}-scheduler"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "scheduler.amazonaws.com" }
      Condition = {
        StringEquals = {
          "aws:SourceAccount" = var.aws_account_id
          "aws:SourceArn"     = aws_scheduler_schedule_group.hold_expiry.arn
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "hold_expiry_scheduler" {
  name = "InvokeHoldExpiry"
  role = aws_iam_role.hold_expiry_scheduler.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "lambda:InvokeFunction"
      Resource = aws_lambda_alias.hold_expiry.arn
    }]
  })
}

resource "aws_scheduler_schedule" "hold_expiry" {
  name                = var.hold_expiry_name
  group_name          = aws_scheduler_schedule_group.hold_expiry.name
  schedule_expression = "rate(1 minute)"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_alias.hold_expiry.arn
    role_arn = aws_iam_role.hold_expiry_scheduler.arn

    retry_policy {
      maximum_event_age_in_seconds = 60
      maximum_retry_attempts       = 0
    }
  }

  depends_on = [aws_iam_role_policy.hold_expiry_scheduler, aws_lambda_function_event_invoke_config.hold_expiry]
}

resource "aws_cloudwatch_metric_alarm" "hold_expiry_errors" {
  alarm_name          = "${var.hold_expiry_name}-errors"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "Errors"
  namespace           = "AWS/Lambda"
  period              = 60
  statistic           = "Sum"
  threshold           = 1
  treat_missing_data  = "notBreaching"

  dimensions = { FunctionName = aws_lambda_function.hold_expiry.function_name }
}

output "hold_expiry_function_name" {
  value = aws_lambda_function.hold_expiry.function_name
}
