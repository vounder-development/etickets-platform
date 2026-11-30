variable "account_name" {
  type = string
}

variable "account_package_path" {
  type = string
}

variable "account_origin" {
  type = string
}

variable "account_order_recovery" {
  type    = bool
  default = false
}

variable "accounts_table_name" {
  type = string
}

variable "accounts_table_arn" {
  type = string
}

variable "account_cognito" {
  type = object({
    issuer    = string
    client_id = string
    domain    = string
  })
}

resource "aws_cloudwatch_log_group" "account" {
  name              = "/aws/lambda/${var.account_name}"
  retention_in_days = 30
}

resource "aws_iam_role" "account" {
  name = var.account_name
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "account" {
  name = "ManageAccountSessions"
  role = aws_iam_role.account.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      for action, keys in {
        GetItem    = ["SESSION#*", "IDENTITY#*", "PROFILE#*"]
        PutItem    = ["SIGNIN#*", "SESSION#*", "IDENTITY#*", "PROFILE#*"]
        DeleteItem = ["SIGNIN#*", "SESSION#*"]
        } : {
        Effect   = "Allow"
        Action   = "dynamodb:${action}"
        Resource = var.accounts_table_arn
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = keys }
          Null                      = { "dynamodb:LeadingKeys" = "false" }
        }
      }
      ], [{
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.account.arn}:*"
    }])
  })
}

resource "aws_lambda_function" "account" {
  function_name = var.account_name
  filename      = var.account_package_path
  code_sha256   = filebase64sha256(var.account_package_path)
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  architectures = ["arm64"]
  role          = aws_iam_role.account.arn
  memory_size   = 256
  timeout       = 12
  publish       = true

  environment {
    variables = {
      EPS_PROFILE        = "aws-prod"
      ACCOUNT_ORIGIN     = var.account_origin
      ACCOUNTS_TABLE     = var.accounts_table_name
      COGNITO_ISSUER     = var.account_cognito.issuer
      COGNITO_CLIENT_ID  = var.account_cognito.client_id
      COGNITO_DOMAIN     = var.account_cognito.domain
      EPS_ORDER_RECOVERY = var.account_order_recovery ? "1" : "0"
    }
  }

  logging_config {
    log_format = "JSON"
    log_group  = aws_cloudwatch_log_group.account.name
  }

  depends_on = [aws_iam_role_policy.account]
}

resource "aws_lambda_alias" "account" {
  name             = "live"
  function_name    = aws_lambda_function.account.function_name
  function_version = aws_lambda_function.account.version
}

resource "aws_lambda_function_url" "account" {
  function_name      = aws_lambda_function.account.function_name
  qualifier          = aws_lambda_alias.account.name
  authorization_type = "AWS_IAM"
}

output "account_function_name" {
  value = aws_lambda_function.account.function_name
}

output "account_alias" {
  value = aws_lambda_alias.account.name
}

output "account_function_url" {
  value = aws_lambda_function_url.account.function_url
}
