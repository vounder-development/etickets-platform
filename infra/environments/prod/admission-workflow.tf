variable "prototype_admission_rates" {
  description = "Maximum admissions per second per event and per merchant share for an event."
  type        = object({ operator = number, merchant = number })
  default     = { operator = 2, merchant = 2 }

  validation {
    condition     = alltrue([for rate in [var.prototype_admission_rates.operator, var.prototype_admission_rates.merchant] : rate >= 0.2 && rate <= 4])
    error_message = "Each admission rate must be between 0.2 and 4 permits per second."
  }
}

resource "aws_iam_role" "admission_workflow" {
  name = "${local.prototype_name}-admission"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "states.amazonaws.com" }
      Condition = { StringEquals = { "aws:SourceAccount" = var.aws_account_id }, ArnLike = {
        "aws:SourceArn" = "arn:aws:states:${var.aws_region}:${var.aws_account_id}:stateMachine:${local.prototype_name}-admission"
      } }
    }]
  })
}

resource "aws_iam_role_policy" "admission_workflow" {
  role = aws_iam_role.admission_workflow.id
  name = "InvokeAdmissionWindow"
  policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_alias.prototype.arn
  }] })
}

resource "aws_sfn_state_machine" "admission" {
  name     = "${local.prototype_name}-admission"
  role_arn = aws_iam_role.admission_workflow.arn
  type     = "STANDARD"
  definition = jsonencode({
    StartAt        = "Minute"
    TimeoutSeconds = 75
    States = {
      Minute = {
        Type = "Parallel"
        Branches = [for offset in range(0, 60, 5) : {
          StartAt = "Wait${offset}"
          States = {
            "Wait${offset}" = { Type = "Wait", Seconds = offset, Next = "Admit${offset}" }
            "Admit${offset}" = {
              Type           = "Task"
              Resource       = "arn:aws:states:::lambda:invoke"
              TimeoutSeconds = 15
              Parameters = { FunctionName = aws_lambda_alias.prototype.arn, Payload = {
                operation = "admission-window", "startedAt.$" = "$$.Execution.StartTime", offsetSeconds = offset
              } }
              Catch = [{ ErrorEquals = ["States.ALL"], Next = "WindowFailed${offset}" }]
              End   = true
            }
            "WindowFailed${offset}" = { Type = "Pass", End = true }
          }
        }]
        End = true
      }
    }
  })
  depends_on = [aws_iam_role_policy.admission_workflow]
}

resource "aws_scheduler_schedule" "admission" {
  name                = "admission-windows"
  group_name          = aws_scheduler_schedule_group.prototype.name
  schedule_expression = "rate(1 minute)"
  state               = var.checkout_prototype && length(var.prototype_queue_event_ids) > 0 ? "ENABLED" : "DISABLED"

  flexible_time_window { mode = "OFF" }

  target {
    arn      = aws_sfn_state_machine.admission.arn
    role_arn = aws_iam_role.prototype_scheduler.arn
    input    = "{}"
    retry_policy {
      maximum_event_age_in_seconds = 60
      maximum_retry_attempts       = 0
    }
  }

  depends_on = [aws_iam_role_policy.prototype_scheduler]
}
