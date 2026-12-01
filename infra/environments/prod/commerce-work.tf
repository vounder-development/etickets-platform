variable "prototype_sandbox_auto_credit" {
  description = "Allow the reconciliation worker to send full credits for verified Sandbox captures without a ticket allocation."
  type        = bool
  default     = true
}

locals {
  commerce_workers = { for key, worker in {
    reconcile = {
      mode = "PAYMENT"
      read = ["NETOPIA#*", "ORDER#*", "HOLD#*", "INVENTORY#*"]
      writes = {
        PutItem            = ["NETOPIA#*", "TICKET_WORK#*", "BUYER#*"]
        UpdateItem         = ["HOLD#*", "INVENTORY#*", "NETOPIA#*"]
        ConditionCheckItem = ["ORDER#*", "NETOPIA#*"]
      }
    }
    tickets = {
      mode = "TICKETS"
      read = ["NETOPIA#*", "TICKET_WORK#*"]
      writes = {
        PutItem    = ["NETOPIA#*", "TICKET#*", "TICKET_CREDENTIAL#*", "MAIL#OUTBOX"]
        DeleteItem = ["TICKET_WORK#*"]
      }
    }
  } : key => worker if var.checkout_prototype }
}

resource "aws_sqs_queue" "commerce_work_dlq" {
  count                     = var.checkout_prototype ? 1 : 0
  name                      = "${local.prototype_name}-commerce-dlq"
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "commerce_work" {
  for_each                   = local.commerce_workers
  name                       = "${local.prototype_name}-${each.key}"
  visibility_timeout_seconds = 300
  sqs_managed_sse_enabled    = true
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.commerce_work_dlq[0].arn
    maxReceiveCount     = 5
  })
}

resource "aws_cloudwatch_log_group" "commerce_work" {
  for_each          = local.commerce_workers
  name              = "/aws/lambda/${local.prototype_name}-${each.key}"
  retention_in_days = 14
}

resource "aws_iam_role" "commerce_work" {
  for_each = local.commerce_workers
  name     = "${local.prototype_name}-${each.key}"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" } }]
  })
}

resource "aws_iam_role_policy" "commerce_work" {
  for_each = local.commerce_workers
  role     = aws_iam_role.commerce_work[each.key].id
  name     = "ProcessCommerceWork"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.commerce_work[each.key].arn}:*"
      },
      {
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
        Resource = aws_sqs_queue.commerce_work[each.key].arn
      },
      {
        Effect   = "Allow"
        Action   = "sqs:SendMessage"
        Resource = each.key == "reconcile" ? values(aws_sqs_queue.commerce_work)[*].arn : [aws_sqs_queue.access_mail.arn]
      },
      {
        Effect   = "Allow"
        Action   = "dynamodb:Query"
        Resource = "${module.prototype_persistence.commerce_table_arn}/index/${module.prototype_persistence.hold_due_index_name}"
        Condition = {
          "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["WORK#${each.value.mode}"] }
          Null                        = { "dynamodb:LeadingKeys" = "false" }
        }
      },
      {
        Effect   = "Allow"
        Action   = "dynamodb:GetItem"
        Resource = module.prototype_persistence.commerce_table_arn
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = each.value.read }
          Null                      = { "dynamodb:LeadingKeys" = "false" }
        }
      },
      ], [for action, keys in each.value.writes : {
        Effect   = "Allow"
        Action   = "dynamodb:${action}"
        Resource = module.prototype_persistence.commerce_table_arn
        Condition = {
          "ForAllValues:StringLike"  = { "dynamodb:LeadingKeys" = keys }
          "ForAnyValue:StringEquals" = { "dynamodb:EnclosingOperation" = ["TransactWriteItems"] }
          Null                       = { "dynamodb:LeadingKeys" = "false" }
        }
      }], each.key == "reconcile" ? [
      { Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = data.aws_secretsmanager_secret.prototype_netopia_sandbox[0].arn },
      { Effect = "Allow", Action = "ssm:GetParameter", Resource = "arn:aws:ssm:${var.aws_region}:${var.aws_account_id}:parameter${local.prototype_netopia_ipn_key_parameter}" },
    ] : [])
  })
}

resource "aws_lambda_function" "commerce_work" {
  for_each      = local.commerce_workers
  function_name = "${local.prototype_name}-${each.key}"
  filename      = var.prototype_package_path
  code_sha256   = filebase64sha256(var.prototype_package_path)
  handler       = "index.paymentWorker"
  runtime       = "nodejs24.x"
  architectures = ["arm64"]
  role          = aws_iam_role.commerce_work[each.key].arn
  memory_size   = 384
  timeout       = 50

  environment {
    variables = merge({
      EPS_PROFILE    = "aws-commerce-worker"
      WORK_MODE      = each.value.mode
      COMMERCE_TABLE = module.prototype_persistence.commerce_table_name
      HOLD_DUE_INDEX = module.prototype_persistence.hold_due_index_name
      }, each.key == "reconcile" ? {
      PROTOTYPE_ORIGIN                  = local.account_origin
      PAYMENT_WORK_QUEUE                = aws_sqs_queue.commerce_work["reconcile"].id
      TICKET_WORK_QUEUE                 = aws_sqs_queue.commerce_work["tickets"].id
      NETOPIA_SANDBOX_AUTO_CREDIT       = tostring(var.prototype_sandbox_auto_credit)
      NETOPIA_SANDBOX_SECRET_ARN        = data.aws_secretsmanager_secret.prototype_netopia_sandbox[0].arn
      NETOPIA_SANDBOX_IPN_KEY_PARAMETER = local.prototype_netopia_ipn_key_parameter
      NETOPIA_SANDBOX_CALLBACK_ORIGIN   = local.prototype_netopia_callback_origin
      } : {
      ACCESS_MAIL_QUEUE = aws_sqs_queue.access_mail.id
    })
  }

  logging_config {
    log_format = "JSON"
    log_group  = aws_cloudwatch_log_group.commerce_work[each.key].name
  }

  depends_on = [aws_iam_role_policy.commerce_work]
}

resource "aws_lambda_event_source_mapping" "commerce_work" {
  for_each                = local.commerce_workers
  event_source_arn        = aws_sqs_queue.commerce_work[each.key].arn
  function_name           = aws_lambda_function.commerce_work[each.key].arn
  batch_size              = 4
  function_response_types = ["ReportBatchItemFailures"]
  scaling_config {
    maximum_concurrency = 8
  }
}

resource "aws_scheduler_schedule" "commerce_work" {
  for_each            = local.commerce_workers
  name                = "commerce-${each.key}"
  group_name          = aws_scheduler_schedule_group.prototype.name
  schedule_expression = "rate(1 minute)"

  flexible_time_window { mode = "OFF" }

  target {
    arn      = aws_lambda_function.commerce_work[each.key].arn
    role_arn = aws_iam_role.prototype_scheduler.arn
    input    = jsonencode({ operation = "commerce-work" })

    retry_policy {
      maximum_event_age_in_seconds = 60
      maximum_retry_attempts       = 0
    }
  }

  depends_on = [aws_iam_role_policy.prototype_scheduler]
}
