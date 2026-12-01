resource "aws_lambda_function_event_invoke_config" "prototype_tick" {
  function_name                = aws_lambda_function.prototype.function_name
  qualifier                    = aws_lambda_alias.prototype.name
  maximum_event_age_in_seconds = 60
  maximum_retry_attempts       = 0
}

resource "aws_scheduler_schedule_group" "prototype" {
  name = local.prototype_name
}

resource "aws_iam_role" "prototype_scheduler" {
  name = "${local.prototype_name}-scheduler"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "scheduler.amazonaws.com" }
      Condition = {
        StringEquals = {
          "aws:SourceAccount" = var.aws_account_id
          "aws:SourceArn"     = aws_scheduler_schedule_group.prototype.arn
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "prototype_scheduler" {
  name = "InvokePrototypeTick"
  role = aws_iam_role.prototype_scheduler.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "lambda:InvokeFunction"
      Resource = concat([aws_lambda_alias.prototype.arn, aws_lambda_function.access_mail.arn], values(aws_lambda_function.commerce_work)[*].arn)
      }, {
      Effect   = "Allow"
      Action   = "states:StartExecution"
      Resource = aws_sfn_state_machine.admission.arn
    }]
  })
}

resource "aws_scheduler_schedule" "prototype_tick" {
  name                = "checkout-tick"
  group_name          = aws_scheduler_schedule_group.prototype.name
  schedule_expression = "rate(1 minute)"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_alias.prototype.arn
    role_arn = aws_iam_role.prototype_scheduler.arn
    input    = <<-JSON
      {"operation":"tick","scheduledAt":"<aws.scheduler.scheduled-time>"}
    JSON

    retry_policy {
      maximum_event_age_in_seconds = 60
      maximum_retry_attempts       = 0
    }
  }

  depends_on = [aws_iam_role_policy.prototype_scheduler, aws_lambda_function_event_invoke_config.prototype_tick]
}
