variable "access_mail_package_path" {
  type = string

  validation {
    condition     = fileexists(var.access_mail_package_path)
    error_message = "Build the access mail Lambda package with make build-api before planning."
  }
}

locals {
  access_mail_name     = "eps-prod-access-mail"
  access_mail_domain   = "vounder.dev"
  access_mail_sender   = "bilete@${local.access_mail_domain}"
  access_mail_identity = "arn:aws:ses:${var.aws_region}:${var.aws_account_id}:identity/${local.access_mail_domain}"
}

resource "aws_kms_key" "access_mail" {
  description              = "Derive single-use EPS mail proofs without storing raw tokens"
  customer_master_key_spec = "HMAC_256"
  key_usage                = "GENERATE_VERIFY_MAC"
  deletion_window_in_days  = 30
}

resource "aws_kms_alias" "access_mail" {
  name          = "alias/${local.access_mail_name}"
  target_key_id = aws_kms_key.access_mail.key_id
}

resource "aws_sqs_queue" "access_mail_dlq" {
  name                      = "${local.access_mail_name}-dlq"
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "access_mail" {
  name                       = local.access_mail_name
  visibility_timeout_seconds = 180
  sqs_managed_sse_enabled    = true
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.access_mail_dlq.arn
    maxReceiveCount     = 5
  })
}

resource "aws_sesv2_configuration_set" "access_mail" {
  configuration_set_name = local.access_mail_name
}

resource "aws_sns_topic" "access_mail" {
  name = local.access_mail_name
}

resource "aws_sns_topic_policy" "access_mail" {
  arn = aws_sns_topic.access_mail.arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ses.amazonaws.com" }
      Action    = "sns:Publish"
      Resource  = aws_sns_topic.access_mail.arn
      Condition = { StringEquals = { "AWS:SourceAccount" = var.aws_account_id } }
    }]
  })
}

resource "aws_sqs_queue_policy" "access_mail" {
  queue_url = aws_sqs_queue.access_mail.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "sns.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.access_mail.arn
      Condition = { ArnEquals = { "aws:SourceArn" = aws_sns_topic.access_mail.arn } }
    }]
  })
}

resource "aws_sns_topic_subscription" "access_mail" {
  topic_arn            = aws_sns_topic.access_mail.arn
  protocol             = "sqs"
  endpoint             = aws_sqs_queue.access_mail.arn
  raw_message_delivery = true
  depends_on           = [aws_sqs_queue_policy.access_mail]
}

resource "aws_sesv2_configuration_set_event_destination" "access_mail" {
  configuration_set_name = aws_sesv2_configuration_set.access_mail.configuration_set_name
  event_destination_name = "mail-status"
  event_destination {
    enabled              = true
    matching_event_types = ["DELIVERY", "BOUNCE", "COMPLAINT"]
    sns_destination {
      topic_arn = aws_sns_topic.access_mail.arn
    }
  }
  depends_on = [aws_sns_topic_policy.access_mail, aws_sns_topic_subscription.access_mail]
}

resource "aws_cloudwatch_log_group" "access_mail" {
  name              = "/aws/lambda/${local.access_mail_name}"
  retention_in_days = 14
}

resource "aws_iam_role" "access_mail" {
  name = local.access_mail_name
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "access_mail" {
  role = aws_iam_role.access_mail.id
  name = "DeliverAccessMail"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      for action, keys in {
        GetItem    = ["MAIL#*", "ACCESS_PROOF#*", "TICKET#*"]
        PutItem    = ["MAIL#*", "ACCESS_PROOF#*"]
        UpdateItem = ["MAIL#*"]
        DeleteItem = ["MAIL#OUTBOX"]
        Query      = ["MAIL#OUTBOX"]
        } : {
        Effect   = "Allow"
        Action   = "dynamodb:${action}"
        Resource = module.prototype_persistence.commerce_table_arn
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = keys }
          Null                      = { "dynamodb:LeadingKeys" = "false" }
        }
        }], [{
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes", "sqs:SendMessage"]
        Resource = aws_sqs_queue.access_mail.arn
        }, {
        Effect    = "Allow"
        Action    = "ses:SendEmail"
        Resource  = [local.access_mail_identity, "arn:aws:ses:${var.aws_region}:${var.aws_account_id}:configuration-set/${local.access_mail_name}"]
        Condition = { StringEquals = { "ses:FromAddress" = local.access_mail_sender } }
        }, {
        Effect   = "Allow"
        Action   = "kms:GenerateMac"
        Resource = aws_kms_key.access_mail.arn
        }, {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.access_mail.arn}:*"
    }])
  })
}

resource "aws_lambda_function" "access_mail" {
  function_name = local.access_mail_name
  filename      = var.access_mail_package_path
  code_sha256   = filebase64sha256(var.access_mail_package_path)
  role          = aws_iam_role.access_mail.arn
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  architectures = ["arm64"]
  timeout       = 24
  memory_size   = 256

  environment {
    variables = {
      COMMERCE_TABLE            = module.prototype_persistence.commerce_table_name
      PROTOTYPE_ORIGIN          = local.account_origin
      ACCESS_MAIL_KEY           = aws_kms_key.access_mail.arn
      ACCESS_MAIL_QUEUE         = aws_sqs_queue.access_mail.id
      ACCESS_MAIL_FROM          = "EPS <${local.access_mail_sender}>"
      ACCESS_MAIL_CONFIGURATION = aws_sesv2_configuration_set.access_mail.configuration_set_name
    }
  }

  depends_on = [aws_iam_role_policy.access_mail, aws_sesv2_configuration_set_event_destination.access_mail]
}

resource "aws_lambda_event_source_mapping" "access_mail" {
  event_source_arn        = aws_sqs_queue.access_mail.arn
  function_name           = aws_lambda_function.access_mail.arn
  batch_size              = 8
  function_response_types = ["ReportBatchItemFailures"]
  scaling_config {
    maximum_concurrency = 4
  }
}

resource "aws_scheduler_schedule" "access_mail" {
  name                = "access-mail-outbox"
  group_name          = aws_scheduler_schedule_group.prototype.name
  schedule_expression = "rate(1 minute)"
  flexible_time_window {
    mode = "OFF"
  }
  target {
    arn      = aws_lambda_function.access_mail.arn
    role_arn = aws_iam_role.prototype_scheduler.arn
    input    = jsonencode({ operation = "dispatch" })
  }
  depends_on = [aws_iam_role_policy.prototype_scheduler]
}

resource "aws_cloudwatch_metric_alarm" "access_mail_dlq" {
  alarm_name          = "${local.access_mail_name}-dlq"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.access_mail_dlq.name }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
}
