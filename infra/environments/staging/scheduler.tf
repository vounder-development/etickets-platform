resource "aws_lambda_function_event_invoke_config" "tick" {
  function_name                = aws_lambda_function.staging.function_name
  qualifier                    = aws_lambda_alias.staging.name
  maximum_event_age_in_seconds = 60
  maximum_retry_attempts       = 0
}

resource "aws_scheduler_schedule_group" "staging" {
  name = "eps-staging"
}

resource "aws_iam_role" "scheduler" {
  name = "eps-staging-scheduler"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "scheduler.amazonaws.com" }
      Condition = {
        StringEquals = {
          "aws:SourceAccount" = var.aws_account_id
          "aws:SourceArn"     = aws_scheduler_schedule_group.staging.arn
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "scheduler" {
  name = "InvokeStagingTick"
  role = aws_iam_role.scheduler.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "lambda:InvokeFunction"
      Resource = aws_lambda_alias.staging.arn
    }]
  })
}

resource "aws_scheduler_schedule" "tick" {
  name                = "admission-tick"
  group_name          = aws_scheduler_schedule_group.staging.name
  schedule_expression = "rate(1 minute)"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_alias.staging.arn
    role_arn = aws_iam_role.scheduler.arn
    input    = <<-JSON
      {"operation":"tick","scheduledAt":"<aws.scheduler.scheduled-time>"}
    JSON

    retry_policy {
      maximum_event_age_in_seconds = 60
      maximum_retry_attempts       = 0
    }
  }

  depends_on = [aws_iam_role_policy.scheduler, aws_lambda_function_event_invoke_config.tick]
}
