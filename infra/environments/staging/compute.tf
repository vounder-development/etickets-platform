locals {
  name                 = "eps-staging-api"
  sandbox_payment_keys = local.netopia_sandbox_enabled ? ["NETOPIA#*", "TICKET#*"] : []
  writes = {
    ConditionCheckItem = concat(["HOLD#*", "ADMISSION#*"], local.netopia_sandbox_enabled ? ["ORDER#*", "NETOPIA#*"] : [])
    PutItem            = concat(["PERMIT#*", "TICK#*", "HOLD#*", "HOLD_RECEIPT#*", "ORDER#*", "ORDER_RECEIPT#*"], local.sandbox_payment_keys, local.netopia_sandbox_enabled ? ["TICKET_CREDENTIAL#*"] : [])
    UpdateItem         = concat(["PERMIT#*", "HOLD#*", "INVENTORY#*"], local.netopia_sandbox_enabled ? ["ORDER#*"] : [])
  }
  queries = {
    (module.persistence.waiting_index_name)  = ["WAIT#*"]
    (module.persistence.hold_due_index_name) = [for shard in range(8) : "HOLD#${shard}"]
  }
}

resource "aws_cloudwatch_log_group" "staging" {
  name              = "/aws/lambda/${local.name}"
  retention_in_days = 14
}

resource "aws_iam_role" "staging" {
  name = local.name
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "staging" {
  name = "UseStagingData"
  role = aws_iam_role.staging.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([{
      Effect   = "Allow"
      Action   = ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query"]
      Resource = module.persistence.catalog_table_arn
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["PUBLISHED#*", "PUBLIC_ALIAS#*", "PUBLIC#*"] }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
      }, {
      Effect   = "Allow"
      Action   = "dynamodb:ConditionCheckItem"
      Resource = module.persistence.catalog_table_arn
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["PUBLISHED#*"] }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
      }, {
      Effect   = "Allow"
      Action   = "dynamodb:GetItem"
      Resource = module.persistence.commerce_table_arn
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = concat(["INVENTORY#*", "HOLD#*", "HOLD_RECEIPT#*", "PERMIT#*", "ORDER#*", "ORDER_RECEIPT#*", "ADMISSION#*"], local.sandbox_payment_keys) }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
      }, {
      Effect   = "Allow"
      Action   = "dynamodb:BatchGetItem"
      Resource = module.persistence.commerce_table_arn
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["INVENTORY#*"] }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
      }, {
      Effect   = "Allow"
      Action   = ["dynamodb:GetItem", "dynamodb:PutItem"]
      Resource = module.persistence.accounts_table_arn
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["GUEST#*"] }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
      }, {
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.staging.arn}:*"
      }], [
      for action, keys in local.writes : {
        Effect   = "Allow"
        Action   = "dynamodb:${action}"
        Resource = module.persistence.commerce_table_arn
        Condition = {
          "ForAllValues:StringLike"  = { "dynamodb:LeadingKeys" = keys }
          "ForAnyValue:StringEquals" = { "dynamodb:EnclosingOperation" = ["TransactWriteItems"] }
          Null                       = { "dynamodb:LeadingKeys" = "false" }
        }
      }
      ], [
      for index, keys in local.queries : {
        Effect   = "Allow"
        Action   = "dynamodb:Query"
        Resource = "${module.persistence.commerce_table_arn}/index/${index}"
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = keys }
          Null                      = { "dynamodb:LeadingKeys" = "false" }
        }
      }
    ])
  })
}

resource "aws_lambda_function" "staging" {
  function_name                  = local.name
  filename                       = var.staging_package_path
  code_sha256                    = filebase64sha256(var.staging_package_path)
  handler                        = "index.handler"
  runtime                        = "nodejs24.x"
  architectures                  = ["arm64"]
  role                           = aws_iam_role.staging.arn
  memory_size                    = 256
  timeout                        = 30
  reserved_concurrent_executions = 5
  publish                        = true

  environment {
    variables = merge(
      {
        EPS_PROFILE          = "aws-staging"
        CATALOG_TABLE        = module.persistence.catalog_table_name
        COMMERCE_TABLE       = module.persistence.commerce_table_name
        ACCOUNTS_TABLE       = module.persistence.accounts_table_name
        WAITING_INDEX        = module.persistence.waiting_index_name
        HOLD_DUE_INDEX       = module.persistence.hold_due_index_name
        QUEUE_EVENT_IDS      = "eps-staging-queued"
        STAGING_ORIGIN       = var.staging_origin
        STAGING_PAYMENT_MODE = var.staging_payment_mode
      },
      local.netopia_sandbox_enabled ? {
        NETOPIA_SANDBOX_SECRET_ARN        = local.netopia_sandbox_secret_arn
        NETOPIA_SANDBOX_IPN_KEY_PARAMETER = local.netopia_sandbox_ipn_key_parameter
        NETOPIA_SANDBOX_CALLBACK_ORIGIN   = local.netopia_sandbox_callback_origin
      } : {},
    )
  }

  logging_config {
    log_format = "JSON"
    log_group  = aws_cloudwatch_log_group.staging.name
  }

  depends_on = [aws_iam_role_policy.staging, aws_iam_role_policy.netopia_sandbox]
}

resource "aws_lambda_alias" "staging" {
  name             = "live"
  function_name    = aws_lambda_function.staging.function_name
  function_version = aws_lambda_function.staging.version
}
