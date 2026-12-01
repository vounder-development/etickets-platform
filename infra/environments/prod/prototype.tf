variable "prototype_package_path" {
  type = string

  validation {
    condition     = fileexists(var.prototype_package_path)
    error_message = "Build the prototype Lambda package with make build-api before planning."
  }
}

variable "checkout_prototype" {
  type    = bool
  default = false
}

locals {
  prototype_name       = "eps-prod-prototype"
  prototype_order_keys = concat(["ORDER#*", "ORDER_RECEIPT#*", "TICKET#*"], var.checkout_prototype ? ["NETOPIA#*"] : [])
  prototype_writes = {
    ConditionCheckItem = concat(["HOLD#*", "TICKET#*", "GATE_OPERATOR#*", "SALES_OPERATOR#*", "ADMISSION#*", "INVENTORY#*"], var.checkout_prototype ? ["ORDER#*", "NETOPIA#*"] : [])
    PutItem            = concat(["PERMIT#*", "TICK#*", "HOLD#*", "HOLD_RECEIPT#*", "BUYER#*", "MAIL#OUTBOX", "ACCESS_THROTTLE#*", "ACCESS_GRANT#*", "TICKET_CREDENTIAL#*", "GATE_SCAN#*", "SQUAD#*", "SQUAD_MEMBER#*", "GATE_WAIT#*", "ADMISSION#*", "TICKET_WORK#*", "INVENTORY#*"], local.prototype_order_keys)
    UpdateItem         = ["PERMIT#*", "HOLD#*", "INVENTORY#*", "TICKET#*", "ORDER#*", "ACCESS_PROOF#*"]
  }
  prototype_indexes = {
    (module.prototype_persistence.waiting_index_name)  = ["WAIT#*"]
    (module.prototype_persistence.hold_due_index_name) = concat([for shard in range(8) : "HOLD#${shard}"], ["WORK#AMBIGUOUS", "WORK#PAYMENT"])
  }
}

module "prototype_persistence" {
  source = "../../modules/persistence"

  table_name            = "eps-prototype-catalog"
  commerce_table_name   = "eps-prototype-commerce"
  accounts_table_name   = "eps-prototype-accounts"
  waiting_index_enabled = true
}

resource "aws_cloudwatch_log_group" "prototype" {
  name              = "/aws/lambda/${local.prototype_name}"
  retention_in_days = 14
}

resource "aws_iam_role" "prototype" {
  name = local.prototype_name
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "prototype" {
  name = "UsePrototypeData"
  role = aws_iam_role.prototype.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([{
      Effect   = "Allow"
      Action   = ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query"]
      Resource = module.prototype_persistence.catalog_table_arn
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["PUBLISHED#*", "PUBLIC_ALIAS#*", "PUBLIC#*", "EVENT#*", "ALIAS#*", "TENANT#*", "IDEMPOTENCY#*"] }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
      }, {
      Effect   = "Allow"
      Action   = "dynamodb:ConditionCheckItem"
      Resource = module.prototype_persistence.catalog_table_arn
      Condition = {
        "ForAllValues:StringLike"  = { "dynamodb:LeadingKeys" = ["PUBLISHED#*"] }
        "ForAnyValue:StringEquals" = { "dynamodb:EnclosingOperation" = ["TransactWriteItems"] }
        Null                       = { "dynamodb:LeadingKeys" = "false" }
      }
      }, {
      Effect   = "Allow"
      Action   = "dynamodb:GetItem"
      Resource = module.prototype_persistence.commerce_table_arn
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = concat(["INVENTORY#*", "HOLD#*", "HOLD_RECEIPT#*", "PERMIT#*", "ACCESS_PROOF#*", "ACCESS_INTENT#*", "ACCESS_GRANT#*", "ACCESS_THROTTLE#*", "TICKET_CREDENTIAL#*", "GATE_SCAN#*", "GATE_OPERATOR#*", "SQUAD#*", "ADMISSION#*", "ORGANIZER#*"], local.prototype_order_keys) }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
      }, {
      Effect   = "Allow"
      Action   = "dynamodb:Query"
      Resource = module.prototype_persistence.commerce_table_arn
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["BUYER#*", "ACCESS_GRANT#ACCOUNT#*", "GATE_OPERATOR#*", "SALES_OPERATOR#*", "SQUAD_MEMBER#*", "GATE_WAIT#*", "TICK#*", "ADMISSION_HEALTH#CHECKOUT"] }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
      }, {
      Effect   = "Allow"
      Action   = "dynamodb:PutItem"
      Resource = module.prototype_persistence.commerce_table_arn
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["ACCESS_INTENT#*", "ADMISSION_HEALTH#CHECKOUT"] }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
      }, {
      Effect   = "Allow"
      Action   = "dynamodb:DeleteItem"
      Resource = module.prototype_persistence.accounts_table_arn
      Condition = {
        "ForAllValues:StringLike"  = { "dynamodb:LeadingKeys" = ["GUEST#*"] }
        "ForAnyValue:StringEquals" = { "dynamodb:EnclosingOperation" = ["TransactWriteItems"] }
        Null                       = { "dynamodb:LeadingKeys" = "false" }
      }
      }, {
      Effect   = "Allow"
      Action   = "dynamodb:GetItem"
      Resource = module.persistence.accounts_table_arn
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["SESSION#*"] }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
      }, {
      Effect   = "Allow"
      Action   = "dynamodb:BatchGetItem"
      Resource = module.prototype_persistence.commerce_table_arn
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["INVENTORY#*"] }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
      }, {
      Effect   = "Allow"
      Action   = ["dynamodb:GetItem", "dynamodb:PutItem"]
      Resource = module.prototype_persistence.accounts_table_arn
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["GUEST#*"] }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
      }, {
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.prototype.arn}:*"
      }], [
      for action, keys in local.prototype_writes : {
        Effect   = "Allow"
        Action   = "dynamodb:${action}"
        Resource = module.prototype_persistence.commerce_table_arn
        Condition = {
          "ForAllValues:StringLike"  = { "dynamodb:LeadingKeys" = keys }
          "ForAnyValue:StringEquals" = { "dynamodb:EnclosingOperation" = ["TransactWriteItems"] }
          Null                       = { "dynamodb:LeadingKeys" = "false" }
        }
      }
      ], [
      for index, keys in local.prototype_indexes : {
        Effect   = "Allow"
        Action   = "dynamodb:Query"
        Resource = "${module.prototype_persistence.commerce_table_arn}/index/${index}"
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = keys }
          Null                      = { "dynamodb:LeadingKeys" = "false" }
        }
      }
      ], var.checkout_prototype ? [{
        Effect   = "Allow"
        Action   = "sqs:SendMessage"
        Resource = values(aws_sqs_queue.commerce_work)[*].arn
    }] : [])
  })
}

resource "aws_lambda_function" "prototype" {
  function_name                  = local.prototype_name
  filename                       = var.prototype_package_path
  code_sha256                    = filebase64sha256(var.prototype_package_path)
  handler                        = "index.handler"
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  role                           = aws_iam_role.prototype.arn
  memory_size                    = 512
  timeout                        = 30
  reserved_concurrent_executions = 10
  publish                        = true

  environment {
    variables = merge(
      {
        EPS_PROFILE             = "aws-prototype"
        PROTOTYPE_ORIGIN        = local.account_origin
        PROTOTYPE_PAYMENT_MODE  = var.checkout_prototype ? "NETOPIA_SANDBOX" : "SIMULATED"
        CATALOG_TABLE           = module.prototype_persistence.catalog_table_name
        COMMERCE_TABLE          = module.prototype_persistence.commerce_table_name
        ACCOUNTS_TABLE          = module.prototype_persistence.accounts_table_name
        CUSTOMER_ACCOUNTS_TABLE = module.persistence.accounts_table_name
        WAITING_INDEX           = module.prototype_persistence.waiting_index_name
        HOLD_DUE_INDEX          = module.prototype_persistence.hold_due_index_name
        QUEUE_EVENT_IDS         = var.checkout_prototype ? join(",", sort(tolist(var.prototype_queue_event_ids))) : ""
        BATCH_ADMISSION_ENABLED = tostring(var.checkout_prototype)
        ADMISSION_OPERATOR_RATE = tostring(var.prototype_admission_rates.operator)
        ADMISSION_MERCHANT_RATE = tostring(var.prototype_admission_rates.merchant)
        QUEUE_PROJECTION_ARN    = local.queue_cache_enabled ? aws_lambda_function.queue_projection[0].arn : ""
      },
      var.checkout_prototype ? {
        PAYMENT_WORKERS_ENABLED           = "true"
        PAYMENT_WORK_QUEUE                = aws_sqs_queue.commerce_work["reconcile"].id
        TICKET_WORK_QUEUE                 = aws_sqs_queue.commerce_work["tickets"].id
        NETOPIA_SANDBOX_SECRET_ARN        = data.aws_secretsmanager_secret.prototype_netopia_sandbox[0].arn
        NETOPIA_SANDBOX_IPN_KEY_PARAMETER = local.prototype_netopia_ipn_key_parameter
        NETOPIA_SANDBOX_CALLBACK_ORIGIN   = local.prototype_netopia_callback_origin
      } : {},
    )
  }

  logging_config {
    log_format = "JSON"
    log_group  = aws_cloudwatch_log_group.prototype.name
  }

  depends_on = [aws_iam_role_policy.prototype, aws_iam_role_policy.prototype_netopia_sandbox, aws_iam_role_policy.invoke_queue_projection, aws_iam_role_policy.organizer_catalog]
}

resource "aws_lambda_alias" "prototype" {
  name             = "live"
  function_name    = aws_lambda_function.prototype.function_name
  function_version = aws_lambda_function.prototype.version
}

resource "aws_lambda_function_url" "prototype" {
  function_name      = aws_lambda_function.prototype.function_name
  qualifier          = aws_lambda_alias.prototype.name
  authorization_type = "AWS_IAM"
}

resource "aws_lambda_permission" "prototype_cloudfront_url" {
  statement_id           = "CloudFrontInvokeURL"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.prototype.function_name
  qualifier              = aws_lambda_alias.prototype.name
  principal              = "cloudfront.amazonaws.com"
  source_arn             = module.edge.distribution_arn
  function_url_auth_type = "AWS_IAM"
}

resource "aws_lambda_permission" "prototype_cloudfront_invoke" {
  statement_id             = "CloudFrontInvokeViaURL"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.prototype.function_name
  qualifier                = aws_lambda_alias.prototype.name
  principal                = "cloudfront.amazonaws.com"
  source_arn               = module.edge.distribution_arn
  invoked_via_function_url = true
}

output "checkout_prototype" {
  value = var.checkout_prototype
}

output "prototype_catalog_table_name" {
  value = module.prototype_persistence.catalog_table_name
}

output "prototype_commerce_table_name" {
  value = module.prototype_persistence.commerce_table_name
}

output "prototype_function_url" {
  value = aws_lambda_function_url.prototype.function_url
}
